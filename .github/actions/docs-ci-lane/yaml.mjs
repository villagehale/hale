// A YAML parser for GitHub Actions workflow files. The fast lane uses it when
// actionlint is not on PATH. It covers the block and flow constructs those
// files use, and rejects tab indentation, anchors, aliases, and tags.

const MISSING = Symbol('missing');

export function parseYaml(input) {
  const parser = new Parser(String(input));
  const value = parser.parseDocument();
  return value === MISSING ? null : value;
}

class Parser {
  constructor(text) {
    this.lines = text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .split('\n');
    this.i = 0;
  }

  parseDocument() {
    this.skipIgnorable();
    if (this.eof()) return null;
    const value = this.parseNode(0);
    this.skipIgnorable();
    if (!this.eof()) throw this.error('unexpected content');
    return value;
  }

  eof() {
    return this.i >= this.lines.length;
  }

  error(message) {
    return new Error(`YAML line ${Math.min(this.i + 1, this.lines.length)}: ${message}`);
  }

  errorAt(index, message) {
    return new Error(`YAML line ${index + 1}: ${message}`);
  }

  indentAt(index) {
    const line = this.lines[index] ?? '';
    let n = 0;
    for (const ch of line) {
      if (ch === ' ') n += 1;
      else if (ch === '\t') throw this.errorAt(index, 'tab indentation');
      else break;
    }
    return n;
  }

  skipIgnorable() {
    while (!this.eof()) {
      const trimmed = this.lines[this.i].trim();
      if (trimmed === '' || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
        this.i += 1;
        continue;
      }
      break;
    }
  }

  parseNode(minIndent) {
    this.skipIgnorable();
    if (this.eof()) return MISSING;
    const indent = this.indentAt(this.i);
    if (indent < minIndent) return MISSING;
    const content = this.lines[this.i].slice(indent);
    if (content === '-' || content.startsWith('- ')) return this.parseSequence(indent);
    return this.parseMap(indent);
  }

  parseMap(indent) {
    const map = {};
    this.fillMap(map, indent);
    return map;
  }

  fillMap(map, indent) {
    while (true) {
      this.skipIgnorable();
      if (this.eof()) return;
      const indentHere = this.indentAt(this.i);
      if (indentHere < indent) return;
      if (indentHere > indent) throw this.error('unexpected indent');
      const content = this.lines[this.i].slice(indentHere);
      if (content === '-' || content.startsWith('- ')) return;
      const { key, rest } = splitKey(content, this.i);
      if (key === '<<') throw this.error('merge keys are not supported');
      this.i += 1;
      map[key] = this.parseValue(rest, indent);
    }
  }

  parseSequence(indent) {
    const seq = [];
    while (true) {
      this.skipIgnorable();
      if (this.eof()) return seq;
      const indentHere = this.indentAt(this.i);
      if (indentHere !== indent) return seq;
      const content = this.lines[this.i].slice(indentHere);
      if (content !== '-' && !content.startsWith('- ')) return seq;
      const rest = content === '-' ? '' : content.slice(2);
      const lineIndex = this.i;
      this.i += 1;
      const body = stripLineComment(rest).trim();
      if (body === '') {
        const nested = this.parseNode(indent + 1);
        seq.push(nested === MISSING ? null : nested);
        continue;
      }
      if (looksLikeKey(body)) {
        const keyIndent = indent + 2;
        const { key, rest: valueRest } = splitKey(rest, lineIndex);
        const map = { [key]: this.parseValue(valueRest, keyIndent) };
        this.fillMap(map, keyIndent);
        seq.push(map);
        continue;
      }
      seq.push(this.parseValue(rest, indent));
    }
  }

  parseValue(rest, parentIndent) {
    const commentStripped = stripLineComment(rest);
    const trimmed = commentStripped.trim();
    if (trimmed === '') {
      const nested = this.parseNode(parentIndent + 1);
      return nested === MISSING ? null : nested;
    }
    if (isBlockIndicator(trimmed)) return this.parseBlock(trimmed, parentIndent);
    if (
      trimmed.startsWith("'") ||
      trimmed.startsWith('"') ||
      trimmed.startsWith('[') ||
      trimmed.startsWith('{')
    ) {
      return this.parseFlowAt(trimmed);
    }
    if (/^[&*!|]/.test(trimmed)) throw this.error(`unsupported scalar ${trimmed.slice(0, 12)}`);
    return plainScalar(trimmed);
  }

  parseFlowAt(first) {
    let buf = first;
    let guard = 0;
    while (!flowClosed(buf)) {
      if (this.eof() || guard > 1000) throw this.error('unclosed flow or quote');
      buf += `\n${this.lines[this.i]}`;
      this.i += 1;
      guard += 1;
    }
    const { value, end } = readFlow(buf, 0);
    const trailing = stripLineComment(buf.slice(end)).trim();
    if (trailing !== '') throw this.error('trailing content after a flow value');
    return value;
  }

  parseBlock(indicator, parentIndent) {
    const spec = readBlockIndicator(indicator);
    const parts = [];
    let contentIndent = spec.explicit == null ? null : parentIndent + spec.explicit;
    while (!this.eof()) {
      const raw = this.lines[this.i];
      if (raw.trim() === '') {
        if (contentIndent == null) {
          this.i += 1;
          continue;
        }
        parts.push({ blank: true, extra: 0, text: '' });
        this.i += 1;
        continue;
      }
      const indent = this.indentAt(this.i);
      if (contentIndent == null) {
        if (indent <= parentIndent) break;
        contentIndent = indent;
      }
      if (indent < contentIndent) break;
      parts.push({ blank: false, extra: indent - contentIndent, text: raw.slice(contentIndent) });
      this.i += 1;
    }
    const text = spec.style === '>' ? foldScalar(parts) : parts.map((part) => part.text).join('\n');
    return chompScalar(text, spec.chomp);
  }
}

function splitKey(content, lineIndex) {
  const trimmed = stripLineComment(content);
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const { value, end } = readQuoted(trimmed, 0);
    const after = trimmed.slice(end).trimStart();
    if (!after.startsWith(':')) {
      throw new Error(`YAML line ${lineIndex + 1}: expected a key`);
    }
    return { key: value, rest: after.slice(1) };
  }
  const match = /^(.*?)(?::[ \t]*$|:[ \t]+)(.*)$/.exec(trimmed);
  if (!match || match[1].trim() === '') {
    throw new Error(`YAML line ${lineIndex + 1}: expected a key`);
  }
  return { key: plainScalar(match[1].trim()), rest: match[2] };
}

function looksLikeKey(text) {
  if (
    text.startsWith("'") ||
    text.startsWith('"') ||
    text.startsWith('[') ||
    text.startsWith('{')
  ) {
    return false;
  }
  return /^(.*?)(?::[ \t]*$|:[ \t]+)/.test(text) && !/^[&*!]/.test(text);
}

function isBlockIndicator(text) {
  return /^[|>][+-]?\d*$|^[|>]\d+[+-]?$/.test(text);
}

function readBlockIndicator(token) {
  const first = /^([|>])([+-])?(\d+)?$/.exec(token);
  if (first && (first[2] || !first[3] || token.length <= 3)) {
    return {
      style: first[1],
      chomp: first[2] === '+' ? 'keep' : first[2] === '-' ? 'strip' : 'clip',
      explicit: first[3] ? Number(first[3]) : null,
    };
  }
  const second = /^([|>])(\d+)([+-])?$/.exec(token);
  if (!second) throw new Error(`YAML: bad block indicator ${token}`);
  return {
    style: second[1],
    chomp: second[3] === '+' ? 'keep' : second[3] === '-' ? 'strip' : 'clip',
    explicit: Number(second[2]),
  };
}

function foldScalar(parts) {
  let out = '';
  let prev = '';
  for (const part of parts) {
    if (part.blank) {
      if (out !== '' && !out.endsWith('\n')) out += '\n';
      out += '\n';
      prev = 'blank';
      continue;
    }
    if (part.extra > 0) {
      if (out !== '' && !out.endsWith('\n')) out += '\n';
      out += part.text;
      prev = 'more';
      continue;
    }
    if (prev === 'normal') out += ' ';
    else if ((prev === 'more' || prev === 'blank') && out !== '' && !out.endsWith('\n'))
      out += '\n';
    out += part.text;
    prev = 'normal';
  }
  return out;
}

function chompScalar(text, mode) {
  if (mode === 'strip') return text.replace(/\n+$/, '');
  if (mode === 'keep') return text;
  if (text === '') return '';
  return `${text.replace(/\n+$/, '')}\n`;
}

function stripLineComment(text) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

function plainScalar(text) {
  if (text === 'null' || text === 'Null' || text === 'NULL' || text === '~') return null;
  if (text === 'true' || text === 'True' || text === 'TRUE') return true;
  if (text === 'false' || text === 'False' || text === 'FALSE') return false;
  return text;
}

function flowClosed(text) {
  try {
    const { end } = readFlow(text, 0);
    const trailing = stripLineComment(text.slice(end)).trim();
    return trailing === '' || text.slice(end).trim() === '' || end <= text.length;
  } catch (err) {
    if (err instanceof Error && err.message === 'unclosed') return false;
    throw err;
  }
}

function readFlow(text, start) {
  const ch = text[start];
  if (ch === "'" || ch === '"') return readQuoted(text, start);
  if (ch === '[') return readFlowSequence(text, start);
  if (ch === '{') return readFlowMap(text, start);
  return readPlainFlow(text, start);
}

function readQuoted(text, start) {
  const quote = text[start];
  let value = '';
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") {
        value += "'";
        i += 1;
        continue;
      }
      if (ch === "'") return { value, end: i + 1 };
      value += ch;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next == null) throw new Error('unclosed');
      value += escaped(next);
      i += 1;
      continue;
    }
    if (ch === '"') return { value, end: i + 1 };
    value += ch;
  }
  throw new Error('unclosed');
}

function escaped(ch) {
  if (ch === 'n') return '\n';
  if (ch === 't') return '\t';
  if (ch === 'r') return '\r';
  if (ch === '\\' || ch === '"') return ch;
  if (ch === '0') return '\0';
  return ch;
}

function readFlowSequence(text, start) {
  const seq = [];
  let i = start + 1;
  while (i < text.length) {
    i = skipFlowSpace(text, i);
    if (text[i] === ']') return { value: seq, end: i + 1 };
    if (text[i] == null) throw new Error('unclosed');
    const item = readFlow(text, i);
    seq.push(item.value);
    i = skipFlowSpace(text, item.end);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === ']') return { value: seq, end: i + 1 };
    throw new Error('unclosed');
  }
  throw new Error('unclosed');
}

function readFlowMap(text, start) {
  const map = {};
  let i = start + 1;
  while (i < text.length) {
    i = skipFlowSpace(text, i);
    if (text[i] === '}') return { value: map, end: i + 1 };
    if (text[i] == null) throw new Error('unclosed');
    const keyToken = readFlow(text, i);
    const key = String(keyToken.value);
    i = skipFlowSpace(text, keyToken.end);
    if (text[i] !== ':') throw new Error('unclosed');
    i = skipFlowSpace(text, i + 1);
    const valueToken = readFlow(text, i);
    map[key] = valueToken.value;
    i = skipFlowSpace(text, valueToken.end);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === '}') return { value: map, end: i + 1 };
    throw new Error('unclosed');
  }
  throw new Error('unclosed');
}

function readPlainFlow(text, start) {
  let i = start;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === '\\' && quote === '"') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ',' || ch === ']' || ch === '}' || ch === '\n') break;
    if (ch === '#' && (i === start || text[i - 1] === ' ')) break;
    i += 1;
  }
  return { value: plainScalar(text.slice(start, i).trim()), end: i };
}

function skipFlowSpace(text, index) {
  let i = index;
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n') i += 1;
  return i;
}
