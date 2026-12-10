import {zeroPad} from './_helpers/zeroPad';
import {createSanitizer, IRedactOptions, mergeRedact, stringify} from './_helpers/sanitizeObject';
import {CapturedMethod, ConsoleMethod, IConsoleSink, rawConsole, subscribeConsole, unsubscribeConsole} from './_helpers/consoleHook';

export interface ILogItem {
    timestamp: number;
    message: string;
}

export interface IMessage<Payload = unknown> {
    id?: string | number;
    payload: Payload;
    clientMsgId: string;
}

export interface IMessageMeta {
    prefix?: string;
    prefixColor?: string;
    messageName?: string;
    /** Extra redaction for this one message, added to the logger's `redact`. */
    redact?: IRedactOptions;
}

export interface ILoggerRedactOptions extends IRedactOptions {
    /** Redact the objects printed to the console too, not only the stored logs; `true` by default. */
    console?: boolean;
}

export interface ILoggerOptions {
    /** Messages whose id it returns `true` for are neither stored nor printed. */
    isRestricted?: (id: string | number) => boolean;
    /** Keys and paths replaced before a value is stored or printed. */
    redact?: ILoggerRedactOptions;
    /** How long a log is kept, in ms; 10 minutes by default, `Infinity` keeps logs until `maxItems` pushes them out. */
    expirationTime?: number;
    /** The most logs kept; the oldest go first. 5000 by default, `Infinity` for no limit. */
    maxItems?: number;
    /**
     * The longest stored message, in characters; the rest is cut and its length noted. 20000 by default,
     * `Infinity` keeps messages whole. Console output is never cut.
     */
    maxMessageLength?: number;
    /** Store what the app passes to `console.log`, `console.warn` and `console.error`; `true` by default. */
    captureConsole?: boolean;
}

export interface ILogger<Message extends IMessage> {
    enable: () => void;
    disable: () => void;
    getLogs: () => ILogItem[];
    info: (text: string, ...causes: unknown[]) => void;
    error: (text: string, ...causes: unknown[]) => void;
    warn: (text: string, ...causes: unknown[]) => void;
    request: (item: Message, meta?: IMessageMeta) => void;
    response: (item: Message, meta?: IMessageMeta) => void;
    event: (item: Message, meta?: IMessageMeta) => void;
    /** Stops capturing the console; the last capturing logger to go puts the console methods back. */
    dispose: () => void;
}

const defaultExpirationTime = 10 * 60 * 1000; // 10 minutes

// Bounds the buffer: without them a chatty app or one huge payload holds memory for the whole expiration time.
const defaultMaxItems = 5000;
const defaultMaxMessageLength = 20_000;

const truncate = (message: string, maxLength: number): string => {
    if (message.length <= maxLength) {
        return message;
    }

    let end = Math.max(Math.floor(maxLength), 0);

    // never leave half of a surrogate pair at the cut
    const last = message.charCodeAt(end - 1);
    if (end > 0 && last >= 0xd800 && last <= 0xdbff) {
        end--;
    }

    return `${message.slice(0, end)}… [${message.length - end} more characters]`;
};

const messageFontColor = 'rgb(50, 57, 65)';

type Sanitize = (value: unknown) => unknown;

const formatValue = (value: unknown, sanitize: Sanitize): string => {
    return typeof value === 'string' ? value : stringify(value, sanitize);
};

const formatCauses = (causes: unknown[], sanitize: Sanitize): string => {
    return causes.length > 0
        ? `, cause: ${causes.map(cause => formatValue(cause, sanitize)).join(' ')}`
        : '';
};

/**
 * Loggers whose keys are equal format a captured console call and print its values the same way, so the
 * console hook does it once for all of them. The key is shared with other copies and versions of the package
 * through the console hook: bump its version when the format of a captured call changes. A censor function
 * cannot be compared by value, so a logger with one gets no key and is never shared.
 */
const consoleShareKey = (rules: IRedactOptions, redactConsole: boolean): string | undefined => {
    const {keys = [], paths = [], censor} = rules;

    if (typeof censor === 'function') {
        return undefined;
    }

    const matchers = keys.map(key => typeof key === 'string' ? ['s', key] : ['r', key.source, key.flags]);

    return `capture/v1:${JSON.stringify([matchers, paths, censor ?? null, redactConsole])}`;
};

/**
 * Creates a logger. The second argument is either the options or, as in earlier versions,
 * the `isRestricted` function alone.
 */
export const createLogger = <Message extends IMessage>(
    isEnabled: boolean, options?: ILoggerOptions | ((id: string | number) => boolean),
): ILogger<Message> => {
    const {
        isRestricted,
        redact,
        expirationTime = defaultExpirationTime,
        maxItems = defaultMaxItems,
        maxMessageLength = defaultMaxMessageLength,
        captureConsole = true,
    }: ILoggerOptions = typeof options === 'function'
        ? {isRestricted: options}
        : options ?? {};

    const {console: redactConsole = true, ...redactRules} = redact ?? {};

    const serialize = createSanitizer({redact: redactRules});
    const preserve = createSanitizer({redact: redactRules, preserve: true});

    const forConsole = (value: unknown, sanitizeForConsole: Sanitize = preserve) => {
        return redactConsole ? sanitizeForConsole(value) : value;
    };

    let enabled = isEnabled;

    const logs: ILogItem[] = [];

    // logs are kept in the order they were written, so the expired and the extra ones are at the start
    const prune = () => {
        const oldest = Date.now() - expirationTime;

        let expired = 0;
        while (expired < logs.length && logs[expired].timestamp < oldest) {
            expired++;
        }

        const extra = Math.max(logs.length - expired - maxItems, 0);

        if (expired + extra > 0) {
            logs.splice(0, expired + extra);
        }
    };

    const pushLog = (log: ILogItem) => {
        logs.push({timestamp: log.timestamp, message: truncate(log.message, maxMessageLength)});

        prune();
    };

    const getDate = () => {
        const date = new Date();

        return {
            timestamp: date.getTime(),
            format: `${zeroPad(date.getDate())}.${zeroPad(date.getMonth() + 1)}.${date.getFullYear()} ${zeroPad(date.getHours())}:${zeroPad(date.getMinutes())}:${zeroPad(date.getSeconds())}.${zeroPad(date.getMilliseconds(), 3)}`,
        };
    };

    const levels: Record<CapturedMethod, string> = {log: 'LOG', warn: 'WARN', error: 'ERROR'};

    // every logger shares one console hook, so creating many loggers never stacks console wrappers
    const formatCaptured = (method: CapturedMethod, text: unknown, causes: unknown[]) => {
        return `${levels[method]}: ${formatValue(text, serialize)}${formatCauses(causes, serialize)}`;
    };

    const storeCaptured = (formatted: string) => {
        const {timestamp, format} = getDate();

        pushLog({timestamp, message: `[${format}] ${formatted}`});
    };

    const sink: IConsoleSink | undefined = captureConsole
        ? {
            store: (method, text, causes) => storeCaptured(formatCaptured(method, text, causes)),
            print: value => forConsole(value),
            shareKey: consoleShareKey(redactRules, redactConsole),
            format: formatCaptured,
            storeFormatted: storeCaptured,
        }
        : undefined;

    if (sink) {
        subscribeConsole(sink);
    }

    const dispose = () => {
        if (sink) {
            unsubscribeConsole(sink);
        }
    };

    const enable = () => {
        enabled = true;
    };

    const disable = () => {
        enabled = false;
    };

    const getLogs = () => {
        prune();

        return logs.slice();
    };

    const write = (method: ConsoleMethod) => {
        return (text: string, ...args: unknown[]) => {
            const causes = args.filter(cause => cause !== undefined);
            const {timestamp, format} = getDate();

            pushLog({timestamp, message: `[${format}] ${text}${formatCauses(causes, serialize)}`});

            if (enabled) {
                rawConsole(method).call(console, text, ...causes.map(cause => forConsole(cause)));
            }
        };
    };

    const info = write('info');
    const error = write('error');
    const warn = write('warn');

    const server = (type: string, color: string) => {
        return (item: Message, meta: IMessageMeta = {}) => {
            const {prefix, prefixColor = '#d2ac7f', messageName, redact: extraRedact} = meta;

            const hasId = item.id !== undefined && item.id !== null;

            if (hasId && isRestricted?.(item.id as string | number)) {
                return;
            }

            const name = messageName ?? (hasId ? item.id : 'unknown');

            const {timestamp, format} = getDate();

            const label = prefix ? `${prefix} ${type}` : type;

            const rules = extraRedact ? mergeRedact(redactRules, extraRedact) : undefined;

            pushLog({
                timestamp,
                message: `[${format}]: ${label} (${name}): ${stringify(item, rules ? createSanitizer({redact: rules}) : serialize)}`,
            });

            if (enabled) {
                const printed = forConsole(item, rules ? createSanitizer({redact: rules, preserve: true}) : preserve);

                if (prefix) {
                    rawConsole('log').call(console,
                        `%c ${prefix} %c ${type} [${name}]`,
                        `background: ${prefixColor}`,
                        `background: ${color}; color: ${messageFontColor}`,
                        printed,
                    );
                } else {
                    rawConsole('log').call(console,
                        `%c ${type} [${name}]`,
                        `background: ${color}; color: ${messageFontColor}`,
                        printed,
                    );
                }
            }
        };
    };

    return {
        enable,
        disable,
        getLogs,
        info,
        error,
        warn,
        request: server('Req', '#daf9d0'),
        response: server('Res', '#cceaf4'),
        event: server('Evt', '#d5d3f3'),
        dispose,
    };
};
