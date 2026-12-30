const ACRONYM_MAP = new Map([
    ['aux', 'Aux'],
    ['hdmi', 'HDMI'],
    ['iec958', 'IEC958'],
    ['mic', 'Mic'],
    ['usb', 'USB'],
]);

export function decodeStoredValue(value) {
    if (!value)
        return '';

    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function makeStableKey(parts) {
    return parts
        .filter(([, value]) => value)
        .map(([label, value]) => `${label}:${encodeURIComponent(value)}`)
        .join(';');
}

export function parseStoredKey(storedKey) {
    const parts = new Map();

    for (const piece of storedKey?.split(';') ?? []) {
        const sep = piece.indexOf(':');
        if (sep === -1)
            continue;

        const label = piece.substring(0, sep);
        const value = piece.substring(sep + 1);
        parts.set(label, decodeStoredValue(value));
    }

    return parts;
}

export function legacyNodeToken(nodeName) {
    const match = nodeName?.match(
        /^(.*)__hw_[^_]+(?:_[^_]+)*_(\d+)__(sink|source)$/
    );
    if (match)
        return `${match[1]}::${match[2]}::${match[3]}`;

    return nodeName ?? '';
}

export function looksLikeLegacyNodeName(value) {
    return /^(?:alsa|bluez|jack|raop)_(?:output|input)\./.test(value ?? '');
}

function trimCandidateDescription(value) {
    return value?.trim() ?? '';
}

function guessOutputLegacyPortLabel(description) {
    const normalized = trimCandidateDescription(description);
    if (!normalized)
        return '';

    let match = normalized.match(/\bHDMI\s*\/\s*DisplayPort\s*(\d+)\s*Output$/i);
    if (match)
        return `[Out] HDMI ${match[1]}`;

    match = normalized.match(/\bHDMI\s*(\d+)\s*Output$/i);
    if (match)
        return `[Out] HDMI ${match[1]}`;

    match = normalized.match(/\bDisplayPort\s*(\d+)\s*Output$/i);
    if (match)
        return `[Out] DisplayPort ${match[1]}`;

    match = normalized.match(/\b(Analog Output|Digital Output(?: \(S\/PDIF\))?|Speaker(?: \+ Headphones)?)$/i);
    if (match)
        return `[Out] ${match[1]}`;

    return '';
}

function guessInputLegacyPortLabel(description) {
    const normalized = trimCandidateDescription(description);
    if (!normalized)
        return '';

    const match = normalized.match(/\b(Headphones Stereo Microphone|Digital Microphone|Headset(?: Jack)?(?: Stereo)? Microphone|Front Microphone|Rear Microphone|Microphone|Analog Input|Line In)$/i);
    if (match)
        return `[In] ${match[1]}`;

    return '';
}

export function guessLegacyPortLabel({
    direction = '',
    streamDescription = '',
    nodeDescription = '',
    deviceDescription = '',
} = {}) {
    const candidates = [streamDescription, nodeDescription, deviceDescription]
        .map(trimCandidateDescription)
        .filter(Boolean);

    for (const candidate of candidates) {
        const guess = direction === 'input'
            ? guessInputLegacyPortLabel(candidate)
            : guessOutputLegacyPortLabel(candidate);
        if (guess)
            return guess;
    }

    return '';
}

export function isLegacyPortBasedKey(storedKey, direction) {
    if (!storedKey?.includes('sysfs:') || !storedKey?.includes('port:'))
        return false;

    const parts = parseStoredKey(storedKey);
    const port = (parts.get('port') ?? '').trim();
    if (!port)
        return false;

    const outputPortPattern = /^\[(?:out|output)\]\s*(?:hdmi|displayport|dp)\s*\d+$/i;
    if (direction === 'output')
        return outputPortPattern.test(port);

    // Input ports accept any label after the bracket, provided something
    // follows it (`port` is trimmed above, so a non-empty remainder is
    // equivalent to the old `\s*.+` tail without the backtracking regex).
    // The remainder must also contain no line terminators, matching the
    // old regex where `.` does not match `\n`, `\r`, `\u2028` or `\u2029`.
    const lowerPort = port.toLowerCase();
    let inputPrefix = null;
    if (lowerPort.startsWith('[input]'))
        inputPrefix = '[input]';
    else if (lowerPort.startsWith('[in]'))
        inputPrefix = '[in]';
    const remainder = inputPrefix !== null
        ? lowerPort.slice(inputPrefix.length) : '';
    return inputPrefix !== null && remainder.trim() !== '' &&
        !/[\n\r\u2028\u2029]/.test(remainder);
}

export function humanizeToken(token) {
    const normalized = token.trim();
    if (!normalized)
        return '';

    const mapped = ACRONYM_MAP.get(normalized.toLowerCase());
    if (mapped)
        return mapped;

    if (/^[A-Z0-9]+$/.test(normalized))
        return normalized;

    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function humanizeSlug(value) {
    const decoded = decodeStoredValue(value)
        .replace(/^\[(?:out|in)\]\s*/i, '')
        .trim();
    if (!decoded)
        return '';

    if (!/[-_]/.test(decoded))
        return decoded;

    return decoded
        .split(/[-_]+/)
        .map(humanizeToken)
        .join(' ');
}

export function humanizeStoredDeviceKey(storedKey) {
    if (!storedKey)
        return '(none)';

    if (!storedKey.includes(':'))
        return humanizeSlug(storedKey);

    const parts = parseStoredKey(storedKey);
    const description = parts.get('desc');
    if (description)
        return description;

    const origin = parts.get('origin');
    const port = parts.get('port');
    if (origin && port)
        return `${origin} — ${humanizeSlug(port)}`;
    if (port)
        return humanizeSlug(port);

    const name = parts.get('name');
    if (name) {
        const segments = name.split('.');
        return humanizeSlug(segments[segments.length - 1] ?? name);
    }

    const sysfs = parts.get('sysfs');
    if (sysfs) {
        const segments = sysfs.split('/').filter(Boolean);
        return segments.length > 0
            ? segments[segments.length - 1]
            : sysfs;
    }

    return decodeStoredValue(storedKey);
}

export function formatStoredDeviceValue(value) {
    if (!value)
        return '(none)';

    const sep = value.indexOf('|');
    const deviceKey = sep === -1 ? value : value.substring(0, sep);
    const description = sep === -1 ? '' : value.substring(sep + 1).trim();

    if (description && description !== deviceKey)
        return description;

    return humanizeStoredDeviceKey(deviceKey);
}
