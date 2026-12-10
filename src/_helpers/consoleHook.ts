export type CapturedMethod = 'log' | 'warn' | 'error';

export type ConsoleMethod = CapturedMethod | 'info';

type ConsoleFn = (...args: unknown[]) => void;

/** What one logger does with a captured console call. */
export interface IConsoleSink {
    /** Formats and stores the call; the only way a hook of 1.2.1, which shares this state, stores a call. */
    store: (method: CapturedMethod, text: unknown, causes: unknown[]) => void;
    /** The value as it should reach the console. */
    print: (value: unknown) => unknown;
    /**
     * Sinks with the same key format a call and print a value the same way, so the hook does it once for all
     * of them: a call costs one serialization, not one per logger. Without a key the sink is never shared.
     */
    shareKey?: string;
    /** The call as `store` would write it, without the timestamp; used with `shareKey`. */
    format?: (method: CapturedMethod, text: unknown, causes: unknown[]) => string;
    /** Stores a call already formatted by `format` of a sink with the same key. */
    storeFormatted?: (formatted: string) => void;
}

interface IWeak<T> {
    deref: () => T | undefined;
}

interface IInstall {
    hook: ConsoleFn;
    original: ConsoleFn;
}

interface IHookState {
    sinks: Set<IWeak<IConsoleSink>>;
    installs: Partial<Record<CapturedMethod, IInstall>>;
}

const capturedMethods: CapturedMethod[] = ['log', 'warn', 'error'];

// One state per process, shared by every copy of the package (a CommonJS and an ES module build loaded side
// by side, two versions in one bundle): each copy patching the console on its own would stack wrappers again.
const stateKey = Symbol.for('@veksa/logger/console-hook/v1');

const getState = (): IHookState => {
    const holder = globalThis as unknown as Record<symbol, IHookState | undefined>;

    let state = holder[stateKey];
    if (!state) {
        state = {sinks: new Set(), installs: {}};
        holder[stateKey] = state;
    }

    return state;
};

// A sink is held weakly: a logger dropped without `dispose` stops capturing once it is garbage collected,
// instead of storing every console call for the rest of the process.
const weak = <T extends object>(value: T): IWeak<T> => {
    const WeakRefCtor = (globalThis as {WeakRef?: new (target: T) => IWeak<T>}).WeakRef;

    return WeakRefCtor ? new WeakRefCtor(value) : {deref: () => value};
};

const liveSinks = (state: IHookState): IConsoleSink[] => {
    const live: IConsoleSink[] = [];

    state.sinks.forEach(ref => {
        const sink = ref.deref();
        if (sink) {
            live.push(sink);
        } else {
            state.sinks.delete(ref);
        }
    });

    return live;
};

const uninstall = (state: IHookState) => {
    capturedMethods.forEach(method => {
        const install = state.installs[method];
        if (!install) {
            return;
        }

        // a method patched again after us stays; our hook inside it now only passes calls through
        if (console[method] === install.hook) {
            console[method] = install.original;
        }

        delete state.installs[method];
    });
};

const storeAll = (sinks: IConsoleSink[], method: CapturedMethod, text: unknown, causes: unknown[]) => {
    const formatted = new Map<string, string>();

    sinks.forEach(sink => {
        const {shareKey, format, storeFormatted} = sink;

        // a sink of an older copy of the package has only `store`
        if (shareKey === undefined || !format || !storeFormatted) {
            sink.store(method, text, causes);
            return;
        }

        let line = formatted.get(shareKey);
        if (line === undefined) {
            line = format(method, text, causes);
            formatted.set(shareKey, line);
        }

        storeFormatted(line);
    });
};

// one printer per key: loggers with the same redaction copy a printed object once, not once each
const sharedPrinters = (sinks: IConsoleSink[]): ((value: unknown) => unknown)[] => {
    const printers = new Map<string, (value: unknown) => unknown>();
    const unshared: ((value: unknown) => unknown)[] = [];

    sinks.forEach(sink => {
        if (sink.shareKey === undefined) {
            unshared.push(sink.print);
        } else if (!printers.has(sink.shareKey)) {
            printers.set(sink.shareKey, sink.print);
        }
    });

    return [...printers.values(), ...unshared];
};

const install = (state: IHookState, method: CapturedMethod) => {
    const original = console[method] as ConsoleFn;

    const hook: ConsoleFn = (text?: unknown, ...causes: unknown[]) => {
        const sinks = state.installs[method]?.hook === hook ? liveSinks(state) : [];

        if (sinks.length === 0) {
            if (state.installs[method]?.hook === hook) {
                uninstall(state);
            }

            original.call(console, text, ...causes);
            return;
        }

        storeAll(sinks, method, text, causes);

        const printers = sharedPrinters(sinks);
        const print = (value: unknown) => printers.reduce((printed, printer) => printer(printed), value);

        original.call(console, print(text), ...causes.map(print));
    };

    state.installs[method] = {hook, original};
    console[method] = hook;
};

/**
 * Starts passing `console.log`, `console.warn` and `console.error` calls to the sink. However many sinks
 * there are, the console carries one hook.
 */
export const subscribeConsole = (sink: IConsoleSink) => {
    const state = getState();

    state.sinks.add(weak(sink));

    capturedMethods.forEach(method => {
        // installed again only when something replaced our hook since
        if (console[method] !== state.installs[method]?.hook) {
            install(state, method);
        }
    });
};

/** Stops passing console calls to the sink; the last one to go puts the console methods back. */
export const unsubscribeConsole = (sink: IConsoleSink) => {
    const state = getState();

    state.sinks.forEach(ref => {
        if (ref.deref() === sink) {
            state.sinks.delete(ref);
        }
    });

    if (liveSinks(state).length === 0) {
        uninstall(state);
    }
};

/** The console method as it was before our hook, so the logger's own output is not captured again. */
export const rawConsole = (method: ConsoleMethod): ConsoleFn => {
    const install = method === 'info' ? undefined : getState().installs[method];

    return install && console[method] === install.hook ? install.original : console[method] as ConsoleFn;
};
