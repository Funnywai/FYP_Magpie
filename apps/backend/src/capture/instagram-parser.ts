export type InstagramMediaType = 'GraphImage' | 'GraphVideo';

export type InstagramPostKind = 'p' | 'reel';

export interface ParsedInstagramEmbed {
  mediaType: InstagramMediaType | null;
  caption: string | null;
  ownerUsername: string | null;
  videoUrl: string | null;
}

export interface ParsedInstagramPostPage {
  mediaType: InstagramMediaType | null;
  caption: string | null;
  carousel: boolean;
  videoUrl: string | null;
}

const CAPTION_KEY = 'edge_media_to_caption';
const OWNER_KEY = 'owner';
const VIDEO_KEY = 'video_url';
const POST_CAPTION_PREFIX =
  /^\d[\d,.]*[KMB]?\s+likes?,\s+\d[\d,.]*[KMB]?\s+comments?\s+-\s+.+?\s+on\s+.+?:\s*/i;

/** Shell copy Instagram serves before any real caption is available. */
const GENERIC_OG_DESCRIPTION = [
  /^Instagram$/i,
  /^See Instagram photos and videos from\b/i,
  /^See Instagram photos and videos(?:\.|…|\.\.\.)?$/i,
];

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: '\u00a0',
  quot: '"',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonBlank(value: string): string | null {
  return value.trim().length > 0 ? value : null;
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z][a-zA-Z0-9]+);/g,
    (match: string, body: string): string => {
      if (body.startsWith('#')) {
        const hexadecimal = body[1] === 'x' || body[1] === 'X';
        const digits = body.slice(hexadecimal ? 2 : 1);
        const codePoint = Number.parseInt(digits, hexadecimal ? 16 : 10);
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
        return String.fromCodePoint(codePoint);
      }
      return NAMED_ENTITIES[body] ?? match;
    },
  );
}

interface HtmlTag {
  name: string;
  attributes: Map<string, string>;
  /** Closing tags are recorded only to walk element ranges. */
  closing: boolean;
  /** Offset of the tag's opening `<`. */
  start: number;
  /** Offset just past the tag's closing `>`. */
  end: number;
}

interface AttributeParseResult {
  attributes: Map<string, string>;
  end: number;
}

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && ((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z'));
}

function isTagNameChar(char: string | undefined): boolean {
  return char !== undefined && !isWhitespace(char) && char !== '>' && char !== '/';
}

function isAttributeNameChar(char: string | undefined): boolean {
  return char !== undefined && !isWhitespace(char) && char !== '=' && char !== '>' && char !== '/';
}

function parseAttributes(html: string, start: number): AttributeParseResult {
  const attributes = new Map<string, string>();
  let index = start;

  while (index < html.length) {
    while (index < html.length && isWhitespace(html[index] ?? '')) index += 1;

    const char = html[index];
    if (char === undefined) break;
    if (char === '>') {
      index += 1;
      break;
    }
    if (char === '/' && html[index + 1] === '>') {
      index += 2;
      break;
    }
    if (char === '/') {
      index += 1;
      continue;
    }

    const nameStart = index;
    while (index < html.length && isAttributeNameChar(html[index])) index += 1;
    if (index === nameStart) {
      index += 1;
      continue;
    }

    const name = html.slice(nameStart, index).toLowerCase();
    while (index < html.length && isWhitespace(html[index] ?? '')) index += 1;

    let value = '';
    if (html[index] === '=') {
      index += 1;
      while (index < html.length && isWhitespace(html[index] ?? '')) index += 1;

      const quote = html[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        const valueStart = index;
        while (index < html.length && html[index] !== quote) index += 1;
        value = html.slice(valueStart, index);
        if (index < html.length) index += 1;
      } else {
        const valueStart = index;
        while (index < html.length) {
          const current = html[index] ?? '';
          if (isWhitespace(current) || current === '>') break;
          index += 1;
        }
        value = html.slice(valueStart, index);
      }
    }

    if (!attributes.has(name)) attributes.set(name, decodeHtmlEntities(value));
  }

  return { attributes, end: index };
}

function findAsciiCaseInsensitive(source: string, needle: string, from: number): number {
  const limit = source.length - needle.length;
  for (let index = from; index <= limit; index += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      const actual = source[index + offset];
      const expected = needle[offset];
      if (actual === undefined || expected === undefined || actual.toLowerCase() !== expected) {
        matched = false;
        break;
      }
    }
    if (matched) return index;
  }
  return -1;
}

function readHtmlTags(html: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let index = 0;

  while (index < html.length) {
    const tagStart = html.indexOf('<', index);
    if (tagStart === -1) break;
    index = tagStart;

    if (html.startsWith('<!--', index)) {
      const commentEnd = html.indexOf('-->', index + 4);
      index = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    const marker = html[index + 1];
    if (marker === '/') {
      let nameEnd = index + 2;
      while (nameEnd < html.length && isTagNameChar(html[nameEnd])) nameEnd += 1;
      const name = html.slice(index + 2, nameEnd).toLowerCase();
      const close = html.indexOf('>', nameEnd);
      const end = close === -1 ? html.length : close + 1;
      if (name.length > 0) {
        tags.push({ name, attributes: new Map(), closing: true, start: index, end });
      }
      index = end;
      continue;
    }
    if (marker === '!' || marker === '?') {
      const close = html.indexOf('>', index + 1);
      index = close === -1 ? html.length : close + 1;
      continue;
    }
    if (!isAsciiLetter(marker)) {
      index += 1;
      continue;
    }

    let nameEnd = index + 1;
    while (nameEnd < html.length && isTagNameChar(html[nameEnd])) nameEnd += 1;
    const name = html.slice(index + 1, nameEnd).toLowerCase();
    const parsed = parseAttributes(html, nameEnd);
    tags.push({
      name,
      attributes: parsed.attributes,
      closing: false,
      start: index,
      end: parsed.end,
    });
    index = parsed.end;

    if (name === 'script' || name === 'style') {
      const closeStart = findAsciiCaseInsensitive(html, `</${name}`, index);
      if (closeStart === -1) {
        index = html.length;
      } else {
        const closeEnd = html.indexOf('>', closeStart);
        index = closeEnd === -1 ? html.length : closeEnd + 1;
      }
    }
  }

  return tags;
}

function skipWhitespace(source: string, start: number): number {
  let index = start;
  while (index < source.length && isWhitespace(source[index] ?? '')) index += 1;
  return index;
}

function findRawObjectStart(source: string, afterKey: number): number | null {
  let index = skipWhitespace(source, afterKey);
  if (source[index] !== ':') return null;
  index = skipWhitespace(source, index + 1);
  return source[index] === '{' ? index : null;
}

function scanRawObject(source: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) break;

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
      if (depth < 0) return null;
    }
  }

  return null;
}

function rawObjectSlices(source: string, key: string): string[] {
  const needle = `"${key}"`;
  const slices: string[] = [];
  let from = 0;

  while (from < source.length) {
    const keyIndex = source.indexOf(needle, from);
    if (keyIndex === -1) break;
    const afterKey = keyIndex + needle.length;
    const objectStart = findRawObjectStart(source, afterKey);
    if (objectStart !== null) {
      const slice = scanRawObject(source, objectStart);
      if (slice !== null) slices.push(slice);
    }
    from = afterKey;
  }

  return slices;
}

interface DecodedChar {
  char: string;
  width: number;
}

function decodeEscapedChar(source: string, index: number): DecodedChar | null {
  const char = source[index];
  if (char === undefined) return null;
  if (char !== '\\') return { char, width: 1 };

  const next = source[index + 1];
  if (next === undefined) return { char: '\\', width: 1 };

  switch (next) {
    case '"':
      return { char: '"', width: 2 };
    case '\\':
      return { char: '\\', width: 2 };
    case '/':
      return { char: '/', width: 2 };
    case 'b':
      return { char: '\b', width: 2 };
    case 'f':
      return { char: '\f', width: 2 };
    case 'n':
      return { char: '\n', width: 2 };
    case 'r':
      return { char: '\r', width: 2 };
    case 't':
      return { char: '\t', width: 2 };
    case 'u': {
      const hex = source.slice(index + 2, index + 6);
      if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), width: 6 };
      }
      return { char: 'u', width: 2 };
    }
    default:
      return { char: next, width: 2 };
  }
}

function findEscapedObjectStart(source: string, from: number): number | null {
  let index = from;
  let sawColon = false;

  while (index < source.length) {
    const decoded = decodeEscapedChar(source, index);
    if (decoded === null) return null;

    if (!sawColon) {
      if (isWhitespace(decoded.char)) {
        index += decoded.width;
        continue;
      }
      if (decoded.char === ':') {
        sawColon = true;
        index += decoded.width;
        continue;
      }
      return null;
    }

    if (isWhitespace(decoded.char)) {
      index += decoded.width;
      continue;
    }
    return decoded.char === '{' ? index : null;
  }

  return null;
}

function scanEscapedObject(source: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let result = '';
  let index = start;

  while (index < source.length) {
    const decoded = decodeEscapedChar(source, index);
    if (decoded === null) return null;

    const char = decoded.char;
    result += char;

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return result;
      if (depth < 0) return null;
    }

    index += decoded.width;
  }

  return null;
}

function escapedObjectSlices(source: string, key: string): string[] {
  const needle = `\\"${key}\\"`;
  const slices: string[] = [];
  let from = 0;

  while (from < source.length) {
    const keyIndex = source.indexOf(needle, from);
    if (keyIndex === -1) break;
    const afterKey = keyIndex + needle.length;
    const objectStart = findEscapedObjectStart(source, afterKey);
    if (objectStart !== null) {
      const slice = scanEscapedObject(source, objectStart);
      if (slice !== null) slices.push(slice);
    }
    from = afterKey;
  }

  return slices;
}

function captionFromJson(json: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  const edges = parsed['edges'];
  if (!Array.isArray(edges) || edges.length === 0) return null;

  const first = edges[0];
  if (!isRecord(first)) return null;
  const node = first['node'];
  if (!isRecord(node)) return null;

  const text = node['text'];
  return typeof text === 'string' ? nonBlank(text) : null;
}

function extractCaption(html: string): string | null {
  for (const slice of rawObjectSlices(html, CAPTION_KEY)) {
    const caption = captionFromJson(slice);
    if (caption !== null) return caption;
  }

  for (const slice of escapedObjectSlices(html, CAPTION_KEY)) {
    const caption = captionFromJson(slice);
    if (caption !== null) return caption;
  }

  return null;
}

function ownerFromJson(json: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  const username = parsed['username'];
  return typeof username === 'string' ? nonBlank(username) : null;
}

function extractOwnerUsername(html: string): string | null {
  for (const slice of rawObjectSlices(html, OWNER_KEY)) {
    const username = ownerFromJson(slice);
    if (username !== null) return username;
  }

  for (const slice of escapedObjectSlices(html, OWNER_KEY)) {
    const username = ownerFromJson(slice);
    if (username !== null) return username;
  }

  return null;
}

function parseJsonString(slice: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return null;
  }
  return typeof parsed === 'string' ? parsed : null;
}

function findRawStringStart(source: string, afterKey: number): number | null {
  let index = skipWhitespace(source, afterKey);
  if (source[index] !== ':') return null;
  index = skipWhitespace(source, index + 1);
  return source[index] === '"' ? index : null;
}

function scanRawString(source: string, quoteIndex: number): number | null {
  let escaped = false;
  for (let index = quoteIndex + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) break;
    if (escaped) escaped = false;
    else if (char === '\\') escaped = true;
    else if (char === '"') return index;
  }
  return null;
}

function rawStringValues(source: string, key: string): string[] {
  const needle = `"${key}"`;
  const values: string[] = [];
  let from = 0;

  while (from < source.length) {
    const keyIndex = source.indexOf(needle, from);
    if (keyIndex === -1) break;
    const afterKey = keyIndex + needle.length;
    const quoteIndex = findRawStringStart(source, afterKey);
    if (quoteIndex !== null) {
      const end = scanRawString(source, quoteIndex);
      if (end !== null) {
        const value = parseJsonString(source.slice(quoteIndex, end + 1));
        if (value !== null) values.push(value);
      }
    }
    from = afterKey;
  }

  return values;
}

function findEscapedStringStart(source: string, from: number): number | null {
  let index = from;
  let sawColon = false;

  while (index < source.length) {
    const decoded = decodeEscapedChar(source, index);
    if (decoded === null) return null;

    if (!sawColon) {
      if (isWhitespace(decoded.char)) {
        index += decoded.width;
        continue;
      }
      if (decoded.char === ':') {
        sawColon = true;
        index += decoded.width;
        continue;
      }
      return null;
    }

    if (isWhitespace(decoded.char)) {
      index += decoded.width;
      continue;
    }
    return decoded.char === '"' ? index : null;
  }

  return null;
}

function scanEscapedString(source: string, quoteIndex: number): string | null {
  const opening = decodeEscapedChar(source, quoteIndex);
  if (opening === null || opening.char !== '"') return null;

  let index = quoteIndex + opening.width;
  let escaped = false;
  let body = '';

  while (index < source.length) {
    const decoded = decodeEscapedChar(source, index);
    if (decoded === null) return null;

    const char = decoded.char;
    if (escaped) {
      body += char;
      escaped = false;
    } else if (char === '\\') {
      body += char;
      escaped = true;
    } else if (char === '"') {
      return parseJsonString(`"${body}"`);
    } else {
      body += char;
    }

    index += decoded.width;
  }

  return null;
}

function escapedStringValues(source: string, key: string): string[] {
  const needle = `\\"${key}\\"`;
  const values: string[] = [];
  let from = 0;

  while (from < source.length) {
    const keyIndex = source.indexOf(needle, from);
    if (keyIndex === -1) break;
    const afterKey = keyIndex + needle.length;
    const quoteIndex = findEscapedStringStart(source, afterKey);
    if (quoteIndex !== null) {
      const value = scanEscapedString(source, quoteIndex);
      if (value !== null) values.push(value);
    }
    from = afterKey;
  }

  return values;
}

function validVideoUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
    if (url.port !== '' || url.hash !== '') return null;
    return value;
  } catch {
    return null;
  }
}

function extractVideoUrl(html: string): string | null {
  const candidates = [...rawStringValues(html, VIDEO_KEY), ...escapedStringValues(html, VIDEO_KEY)];
  for (const value of candidates) {
    const url = validVideoUrl(value);
    if (url !== null) return url;
  }
  return null;
}

function extractMediaType(tags: readonly HtmlTag[]): InstagramMediaType | null {
  const values = new Set<string>();
  for (const tag of tags) {
    const value = tag.attributes.get('data-media-type');
    if (value !== undefined) values.add(value);
  }

  if (values.size !== 1) return null;
  const [value] = values;
  return value === 'GraphImage' || value === 'GraphVideo' ? value : null;
}

function findOgDescriptionContent(tags: readonly HtmlTag[]): string | null {
  for (const tag of tags) {
    if (tag.name !== 'meta') continue;
    const property = tag.attributes.get('property') ?? tag.attributes.get('name');
    if (property === undefined || property.toLowerCase() !== 'og:description') continue;
    const content = tag.attributes.get('content');
    if (content !== undefined && nonBlank(content) !== null) return content;
  }

  return null;
}

function extractOgDescription(tags: readonly HtmlTag[]): string | null {
  const content = findOgDescriptionContent(tags);
  if (content === null) return null;
  const value = nonBlank(content);
  if (value === null) return null;
  const trimmed = value.trim();
  if (GENERIC_OG_DESCRIPTION.some((pattern) => pattern.test(trimmed))) return null;
  return value;
}

function hasClassToken(tag: HtmlTag, token: string): boolean {
  const className = tag.attributes.get('class');
  if (className === undefined) return false;
  return className.split(/[ \t\n\r\f]+/).some((entry) => entry === token);
}

interface HtmlRange {
  start: number;
  end: number;
}

/**
 * The captioned embed puts the caption in a `div.Caption`; a nested
 * `div.CaptionComments` follows the text, so the range stops at the first
 * nested div.
 */
function findCaptionRange(tags: readonly HtmlTag[], html: string): HtmlRange | null {
  for (let index = 0; index < tags.length; index += 1) {
    const tag = tags[index];
    if (tag === undefined || tag.closing || tag.name !== 'div') continue;
    if (!hasClassToken(tag, 'Caption')) continue;

    for (let next = index + 1; next < tags.length; next += 1) {
      const candidate = tags[next];
      if (candidate === undefined || candidate.name !== 'div') continue;
      return { start: tag.end, end: candidate.start };
    }
    return { start: tag.end, end: html.length };
  }
  return null;
}

function skipLeadingCaptionUsername(
  tags: readonly HtmlTag[],
  html: string,
  range: HtmlRange,
): number {
  let start = range.start;
  while (start < range.end && isWhitespace(html[start] ?? '')) start += 1;

  const first = tags.find((tag) => tag.start === start && !tag.closing);
  if (first === undefined || first.name !== 'a' || !hasClassToken(first, 'CaptionUsername')) {
    return start;
  }

  for (const tag of tags) {
    if (tag.start < first.end) continue;
    if (tag.start >= range.end) break;
    if (tag.closing && tag.name === 'a') return tag.end;
  }
  return start;
}

function captionFromCaptionDiv(tags: readonly HtmlTag[], html: string): string | null {
  const range = findCaptionRange(tags, html);
  if (range === null) return null;

  const start = skipLeadingCaptionUsername(tags, html, range);
  let value = '';
  let cursor = start;

  for (const tag of tags) {
    if (tag.start < start) continue;
    if (tag.start >= range.end) break;
    if (tag.start > cursor) value += html.slice(cursor, tag.start);
    cursor = Math.max(cursor, tag.end);
    if (!tag.closing && tag.name === 'br') value += '\n';
  }
  if (cursor < range.end) value += html.slice(cursor, range.end);

  const caption = decodeHtmlEntities(value).trim();
  return caption.length > 0 ? caption : null;
}

function captionFromPostDescription(content: string | null): string | null {
  if (content === null) return null;
  const prefix = POST_CAPTION_PREFIX.exec(content);
  if (prefix === null) return null;

  let caption = content.slice(prefix[0].length).trim();
  if (caption.startsWith('"')) {
    caption = caption.slice(1).trimEnd();
    if (caption.endsWith('.') && caption.slice(0, -1).trimEnd().endsWith('"')) {
      caption = caption.slice(0, -1).trimEnd();
    }
    if (caption.endsWith('"')) caption = caption.slice(0, -1);
  }
  caption = caption.trim();

  return caption.length > 0 ? caption : null;
}

interface PostMediaEvidence {
  mediaType: number | null;
  productType: string | null;
  carousel: boolean;
  videoUrl: string | null;
}

type PostMediaScan =
  { kind: 'found'; evidence: PostMediaEvidence } | { kind: 'conflict' } | { kind: 'none' };

type DirectField =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'array'; slice: string }
  | { kind: 'object'; slice: string }
  | { kind: 'other' };

interface JsonObjectSpan {
  start: number;
  end: number;
  parent: number | null;
}

function scanRawArray(source: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) break;

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '[') {
      depth += 1;
    } else if (char === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
      if (depth < 0) return null;
    }
  }

  return null;
}

function jsonObjectSpans(source: string): JsonObjectSpan[] {
  const spans: JsonObjectSpan[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) break;

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      stack.push(index);
    } else if (char === '}') {
      const start = stack.pop();
      if (start !== undefined) {
        spans.push({
          start,
          end: index + 1,
          parent: stack.length > 0 ? (stack[stack.length - 1] ?? null) : null,
        });
      }
    }
  }

  return spans;
}

function directFieldsOf(source: string, span: JsonObjectSpan): Map<string, DirectField> {
  const fields = new Map<string, DirectField>();
  let index = span.start + 1;

  while (index < span.end - 1) {
    index = skipWhitespace(source, index);
    if (index >= span.end - 1) break;
    if (source[index] !== '"') {
      index += 1;
      continue;
    }

    const keyEnd = scanRawString(source, index);
    if (keyEnd === null) break;
    const key = parseJsonString(source.slice(index, keyEnd + 1));
    if (key === null) {
      index = keyEnd + 1;
      continue;
    }

    index = skipWhitespace(source, keyEnd + 1);
    if (source[index] !== ':') {
      index += 1;
      continue;
    }
    index = skipWhitespace(source, index + 1);

    const marker = source[index];
    if (marker === '"') {
      const valueEnd = scanRawString(source, index);
      if (valueEnd === null) break;
      const value = parseJsonString(source.slice(index, valueEnd + 1));
      if (value !== null) fields.set(key, { kind: 'string', value });
      index = valueEnd + 1;
    } else if (marker === '{') {
      const slice = scanRawObject(source, index);
      if (slice === null) break;
      fields.set(key, { kind: 'object', slice });
      index += slice.length;
    } else if (marker === '[') {
      const slice = scanRawArray(source, index);
      if (slice === null) break;
      fields.set(key, { kind: 'array', slice });
      index += slice.length;
    } else {
      const valueStart = index;
      while (index < span.end) {
        const char = source[index] ?? '';
        if (isWhitespace(char) || char === ',' || char === '}') break;
        index += 1;
      }
      const raw = source.slice(valueStart, index);
      if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
        fields.set(key, { kind: 'number', value: Number(raw) });
      } else {
        fields.set(key, { kind: 'other' });
      }
    }

    index = skipWhitespace(source, index);
    if (source[index] === ',') {
      index += 1;
      continue;
    }
    if (source[index] === '}') break;
    index += 1;
  }

  return fields;
}

function decodeEscapedDocumentOnce(source: string): string | null {
  if (!source.includes('\\"')) return null;

  return source.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (match, body: string): string => {
    if (body.startsWith('u')) {
      const codePoint = Number.parseInt(body.slice(1), 16);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
      return String.fromCodePoint(codePoint);
    }
    switch (body) {
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return match;
    }
  });
}

function videoUrlFromFields(fields: ReadonlyMap<string, DirectField>): string | null {
  const direct = fields.get(VIDEO_KEY);
  if (direct?.kind === 'string') {
    const url = validVideoUrl(direct.value);
    if (url !== null) return url;
  }

  const versions = fields.get('video_versions');
  if (versions?.kind === 'array') {
    for (const value of rawStringValues(versions.slice, 'url')) {
      const url = validVideoUrl(value);
      if (url !== null) return url;
    }
  }

  return null;
}

interface RootMediaCandidate {
  start: number;
  end: number;
  evidence: PostMediaEvidence;
}

function rootCandidates(source: string, shortcode: string): RootMediaCandidate[] {
  const needle = `"code":"${shortcode}"`;
  const spans = jsonObjectSpans(source);
  const byStart = new Map(spans.map((span) => [span.start, span]));
  const seen = new Set<number>();
  const candidates: RootMediaCandidate[] = [];
  let from = 0;

  while (from < source.length) {
    const codeIndex = source.indexOf(needle, from);
    if (codeIndex === -1) break;
    from = codeIndex + needle.length;

    let span = spans
      .filter((candidate) => candidate.start < codeIndex && codeIndex < candidate.end)
      .sort((left, right) => left.start - right.start)
      .pop();

    while (span !== undefined) {
      if (seen.has(span.start)) {
        span = span.parent === null ? undefined : byStart.get(span.parent);
        continue;
      }

      const fields = directFieldsOf(source, span);
      const code = fields.get('code');
      const takenAt = fields.get('taken_at');
      const mediaType = fields.get('media_type');
      if (
        code?.kind === 'string' &&
        code.value === shortcode &&
        takenAt?.kind === 'number' &&
        mediaType?.kind === 'number'
      ) {
        seen.add(span.start);
        const product = fields.get('product_type');
        const productType = product?.kind === 'string' ? product.value : null;
        const carousel =
          mediaType.value === 8 ||
          productType === 'carousel_container' ||
          fields.has('carousel_media_count') ||
          fields.has('img_index');
        candidates.push({
          start: span.start,
          end: span.end,
          evidence: {
            mediaType: mediaType.value,
            productType,
            carousel,
            videoUrl: videoUrlFromFields(fields),
          },
        });
      }

      span = span.parent === null ? undefined : byStart.get(span.parent);
    }
  }

  return candidates
    .filter(
      (candidate) =>
        !candidates.some(
          (other) =>
            other !== candidate && other.start < candidate.start && candidate.end <= other.end,
        ),
    )
    .sort((left, right) => left.start - right.start);
}

function scanPostMedia(source: string, shortcode: string): PostMediaScan {
  const candidates = rootCandidates(source, shortcode);
  if (candidates.length === 0) return { kind: 'none' };

  const signatures = new Set(
    candidates.map(
      ({ evidence }) =>
        `${String(evidence.mediaType)}|${evidence.productType ?? ''}|${String(evidence.carousel)}`,
    ),
  );
  if (signatures.size > 1) return { kind: 'conflict' };

  const first = candidates[0];
  return first === undefined ? { kind: 'none' } : { kind: 'found', evidence: first.evidence };
}

function findPostMediaEvidence(html: string, shortcode: string): PostMediaScan {
  const direct = scanPostMedia(html, shortcode);
  if (direct.kind !== 'none') return direct;

  const decoded = decodeEscapedDocumentOnce(html);
  if (decoded === null) return direct;
  return scanPostMedia(decoded, shortcode);
}

/**
 * `/p/` accepts only a single feed image; `/reel/` accepts only a clips video.
 * Carousels and ambiguous media evidence return a null media type.
 */
export function parseInstagramPostPage(
  html: string,
  shortcode: string,
  kind: InstagramPostKind,
): ParsedInstagramPostPage {
  const tags = readHtmlTags(html);
  const caption = captionFromPostDescription(findOgDescriptionContent(tags));
  const scan = findPostMediaEvidence(html, shortcode);

  if (scan.kind !== 'found') {
    return { caption, mediaType: null, carousel: false, videoUrl: null };
  }

  const evidence = scan.evidence;
  if (evidence.carousel) return { caption, mediaType: null, carousel: true, videoUrl: null };
  if (
    kind === 'p' &&
    evidence.mediaType === 1 &&
    (evidence.productType === null || evidence.productType === 'feed')
  ) {
    return { caption, mediaType: 'GraphImage', carousel: false, videoUrl: null };
  }
  if (kind === 'reel' && evidence.mediaType === 2 && evidence.productType === 'clips') {
    return {
      caption,
      mediaType: 'GraphVideo',
      carousel: false,
      videoUrl: evidence.videoUrl,
    };
  }

  return { caption, mediaType: null, carousel: false, videoUrl: null };
}

export function parseInstagramEmbed(html: string): ParsedInstagramEmbed {
  const tags = readHtmlTags(html);

  return {
    mediaType: extractMediaType(tags),
    caption:
      extractCaption(html) ?? extractOgDescription(tags) ?? captionFromCaptionDiv(tags, html),
    ownerUsername: extractOwnerUsername(html),
    videoUrl: extractVideoUrl(html),
  };
}
