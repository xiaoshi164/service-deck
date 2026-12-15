export type SyntaxLang =
  | 'sql'
  | 'js'
  | 'ts'
  | 'html'
  | 'css'
  | 'json'
  | 'yaml'
  | 'env'
  | 'java'
  | 'python'
  | 'rust'
  | 'go'
  | 'shell'
  | 'markdown'
  | 'plain';

export interface SyntaxLangInfo {
  id: SyntaxLang;
  label: string;
}

export function detectSyntaxLanguage(fileName: string): SyntaxLangInfo {
  const lower = (fileName || '').toLowerCase();
  const base = lower.split('/').pop() || lower;

  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    return { id: 'env', label: 'ENV' };
  }
  if (
    base.endsWith('.properties') ||
    base.endsWith('.ini') ||
    base.endsWith('.conf') ||
    base.endsWith('.cfg') ||
    base === '.gitignore' ||
    base === '.npmrc' ||
    base === '.editorconfig'
  ) {
    return { id: 'env', label: base.endsWith('.properties') ? 'PROPERTIES' : 'CONFIG' };
  }
  if (base.endsWith('.sql')) return { id: 'sql', label: 'SQL' };
  if (base.endsWith('.tsx')) return { id: 'ts', label: 'TSX' };
  if (base.endsWith('.ts') || base.endsWith('.mts') || base.endsWith('.cts')) {
    return { id: 'ts', label: 'TS' };
  }
  if (base.endsWith('.jsx')) return { id: 'js', label: 'JSX' };
  if (base.endsWith('.js') || base.endsWith('.mjs') || base.endsWith('.cjs')) {
    return { id: 'js', label: 'JS' };
  }
  if (base.endsWith('.vue')) return { id: 'html', label: 'VUE' };
  if (base.endsWith('.html') || base.endsWith('.htm')) return { id: 'html', label: 'HTML' };
  if (base.endsWith('.xml') || base.endsWith('.svg') || base.endsWith('.pom')) {
    return { id: 'html', label: 'XML' };
  }
  if (base.endsWith('.css') || base.endsWith('.scss') || base.endsWith('.less')) {
    return { id: 'css', label: base.endsWith('.scss') ? 'SCSS' : base.endsWith('.less') ? 'LESS' : 'CSS' };
  }
  if (base.endsWith('.json') || base.endsWith('.jsonc') || base.endsWith('.json5')) {
    return { id: 'json', label: 'JSON' };
  }
  if (base.endsWith('.yml') || base.endsWith('.yaml')) return { id: 'yaml', label: 'YAML' };
  if (base.endsWith('.toml')) return { id: 'env', label: 'TOML' };
  if (base.endsWith('.java') || base.endsWith('.kt') || base.endsWith('.kts') || base.endsWith('.gradle')) {
    return { id: 'java', label: base.endsWith('.kt') || base.endsWith('.kts') ? 'KOTLIN' : 'JAVA' };
  }
  if (base.endsWith('.py')) return { id: 'python', label: 'PYTHON' };
  if (base.endsWith('.rs')) return { id: 'rust', label: 'RUST' };
  if (base.endsWith('.go')) return { id: 'go', label: 'GO' };
  if (
    base.endsWith('.sh') ||
    base.endsWith('.bash') ||
    base.endsWith('.zsh') ||
    base.endsWith('.ps1') ||
    base.endsWith('.bat') ||
    base.endsWith('.cmd')
  ) {
    return { id: 'shell', label: base.endsWith('.ps1') ? 'POWERSHELL' : 'SHELL' };
  }
  if (base.endsWith('.md') || base.endsWith('.markdown')) return { id: 'markdown', label: 'MARKDOWN' };
  return { id: 'plain', label: 'TEXT' };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function wrap(cls: string, raw: string): string {
  return `<span class="${cls}">${escapeHtml(raw)}</span>`;
}

const JS_TS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'as', 'const', 'let', 'var', 'function', 'return',
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch',
  'finally', 'throw', 'new', 'typeof', 'instanceof', 'in', 'of', 'async', 'await', 'class',
  'extends', 'implements', 'interface', 'type', 'enum', 'public', 'private', 'protected',
  'readonly', 'static', 'abstract', 'void', 'this', 'super', 'yield', 'delete', 'keyof',
  'infer', 'satisfies', 'declare', 'namespace', 'module', 'package',
]);

const JAVA_KEYWORDS = new Set([
  'package', 'import', 'public', 'private', 'protected', 'class', 'interface', 'enum', 'record',
  'extends', 'implements', 'static', 'final', 'abstract', 'synchronized', 'volatile', 'transient',
  'void', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'throws', 'new', 'this', 'super', 'instanceof',
  'boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double', 'var', 'val', 'fun',
  'override', 'data', 'sealed', 'object', 'when', 'in', 'is', 'as', 'suspend',
]);

const RUST_KEYWORDS = new Set([
  'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl',
  'for', 'in', 'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async',
  'await', 'move', 'ref', 'where', 'type', 'as', 'crate', 'self', 'Self', 'super', 'unsafe',
  'extern', 'dyn', 'true', 'false',
]);

const GO_KEYWORDS = new Set([
  'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
  'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue',
  'go', 'defer', 'select', 'fallthrough', 'goto', 'nil', 'true', 'false', 'iota',
]);

const PY_KEYWORDS = new Set([
  'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'in',
  'not', 'and', 'or', 'is', 'try', 'except', 'finally', 'raise', 'with', 'yield', 'lambda',
  'pass', 'break', 'continue', 'async', 'await', 'global', 'nonlocal', 'assert', 'del',
  'True', 'False', 'None',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON',
  'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS', 'INSERT',
  'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'VIEW',
  'INDEX', 'DATABASE', 'SCHEMA', 'PRIMARY', 'FOREIGN', 'KEY', 'REFERENCES', 'UNIQUE', 'DEFAULT',
  'CONSTRAINT', 'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'IF',
  'ASC', 'DESC', 'WITH', 'RECURSIVE', 'RETURNING', 'TRUNCATE', 'COMMENT', 'EXPLAIN', 'USE',
  'SHOW', 'DESCRIBE', 'ADD', 'COLUMN', 'MODIFY', 'CHANGE', 'ENGINE', 'CHARSET', 'COLLATE',
  'AUTO_INCREMENT', 'UNSIGNED', 'CHECK', 'CASCADE', 'ON', 'DUPLICATE', 'REPLACE', 'OVER',
  'PARTITION', 'TRUE', 'FALSE',
]);

const SQL_TYPES = new Set([
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'MEDIUMINT', 'VARCHAR', 'NVARCHAR', 'CHAR',
  'TEXT', 'TINYTEXT', 'MEDIUMTEXT', 'LONGTEXT', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'REAL',
  'BOOLEAN', 'BOOL', 'BIT', 'DATE', 'DATETIME', 'TIMESTAMP', 'TIME', 'YEAR', 'JSON', 'JSONB',
  'BLOB', 'LONGBLOB', 'BINARY', 'VARBINARY', 'UUID', 'SERIAL', 'BIGSERIAL', 'CLOB', 'BYTEA',
]);

const SQL_FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'IFNULL', 'NULLIF', 'CONCAT', 'CONCAT_WS',
  'SUBSTRING', 'SUBSTR', 'TRIM', 'LTRIM', 'RTRIM', 'LOWER', 'UPPER', 'NOW', 'CURRENT_TIMESTAMP',
  'CURRENT_DATE', 'CAST', 'CONVERT', 'DATE_FORMAT', 'ROUND', 'FLOOR', 'CEIL', 'ABS', 'LENGTH',
  'CHAR_LENGTH', 'REPLACE', 'GROUP_CONCAT', 'JSON_EXTRACT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK',
]);

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'until', 'case', 'esac',
  'in', 'function', 'return', 'exit', 'export', 'local', 'readonly', 'set', 'unset', 'echo',
  'cd', 'mkdir', 'rm', 'cp', 'mv', 'param', 'foreach', 'try', 'catch', 'finally', 'throw',
  'call', 'goto', 'start',
]);

function highlightSql(code: string): string {
  const re =
    /(--[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|'(?:''|\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('--') || tok.startsWith('/*') || tok.startsWith('#')) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith("'") || tok.startsWith('"')) {
      out += wrap('syn-string', tok);
    } else if (tok.startsWith('`')) {
      out += wrap('syn-var', tok);
    } else if (/^\d/.test(tok)) {
      out += wrap('syn-number', tok);
    } else {
      const upper = tok.toUpperCase();
      if (SQL_KEYWORDS.has(upper)) {
        out += wrap('syn-keyword', tok);
      } else if (SQL_TYPES.has(upper)) {
        out += wrap('syn-type', tok);
      } else if (SQL_FUNCTIONS.has(upper)) {
        out += wrap('syn-fn', tok);
      } else {
        out += escapeHtml(tok);
      }
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightCLike(code: string, lang: 'js' | 'ts' | 'java' | 'rust' | 'go'): string {
  const kwSet =
    lang === 'java'
      ? JAVA_KEYWORDS
      : lang === 'rust'
        ? RUST_KEYWORDS
        : lang === 'go'
          ? GO_KEYWORDS
          : JS_TS_KEYWORDS;

  const re =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|@[A-Za-z_][A-Za-z0-9_]*|#\[[^\]]*\]|\b(?:0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b(?:true|false|null|undefined|NaN|Infinity)\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('//') || tok.startsWith('/*')) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      out += wrap('syn-string', tok);
    } else if (tok.startsWith('@') || tok.startsWith('#[')) {
      out += wrap('syn-type', tok);
    } else if (/^\d|^0x/i.test(tok) || tok === 'true' || tok === 'false' || tok === 'null' || tok === 'undefined' || tok === 'NaN' || tok === 'Infinity') {
      out += wrap('syn-number', tok);
    } else if (kwSet.has(tok)) {
      out += wrap('syn-keyword', tok);
    } else {
      const nextChar = code[re.lastIndex];
      if (nextChar === '(') {
        out += wrap('syn-fn', tok);
      } else if (/^[A-Z]/.test(tok)) {
        out += wrap('syn-type', tok);
      } else {
        out += escapeHtml(tok);
      }
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightPython(code: string): string {
  const re =
    /(#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|@[A-Za-z_][A-Za-z0-9_.]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('#')) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      out += wrap('syn-string', tok);
    } else if (tok.startsWith('@')) {
      out += wrap('syn-type', tok);
    } else if (/^\d/.test(tok)) {
      out += wrap('syn-number', tok);
    } else if (PY_KEYWORDS.has(tok)) {
      out += wrap('syn-keyword', tok);
    } else if (code[re.lastIndex] === '(') {
      out += wrap('syn-fn', tok);
    } else {
      out += escapeHtml(tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightJson(code: string): string {
  const re =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"(?=\s*:)|"(?:\\.|[^"\\\n])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('//') || tok.startsWith('/*')) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith('"')) {
      const rest = code.slice(re.lastIndex);
      if (/^\s*:/.test(rest)) {
        out += wrap('syn-key', tok);
      } else {
        out += wrap('syn-string', tok);
      }
    } else {
      out += wrap('syn-number', tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightCss(code: string): string {
  const re =
    /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|@[a-zA-Z-]+|#[0-9a-fA-F]{3,8}\b|[a-zA-Z-]+(?=\s*:)|-?\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|deg|fr)?\b|[.#][a-zA-Z_-][a-zA-Z0-9_-]*)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('/*') || tok.startsWith('//')) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      out += wrap('syn-string', tok);
    } else if (tok.startsWith('@')) {
      out += wrap('syn-keyword', tok);
    } else if (/^#[0-9a-fA-F]{3,8}$/.test(tok) || /^-?\d/.test(tok)) {
      out += wrap('syn-number', tok);
    } else if (tok.startsWith('.') || tok.startsWith('#')) {
      out += wrap('syn-type', tok);
    } else if (/^\s*:/.test(code.slice(re.lastIndex))) {
      out += wrap('syn-attr', tok);
    } else {
      out += escapeHtml(tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightHtmlTagBody(tagText: string): string {
  // Highlight <tagName attr="val">
  const re =
    /(^<\/?[A-Za-z][A-Za-z0-9:._-]*|\/?>$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[A-Za-z_:][A-Za-z0-9_.:-]*(?=\s*=))/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagText)) !== null) {
    if (m.index > last) out += escapeHtml(tagText.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('<')) {
      const prefix = tok.startsWith('</') ? '</' : '<';
      out += escapeHtml(prefix) + wrap('syn-tag', tok.slice(prefix.length));
    } else if (tok === '>' || tok === '/>') {
      out += escapeHtml(tok);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      out += wrap('syn-string', tok);
    } else {
      out += wrap('syn-attr', tok);
    }
    last = re.lastIndex;
  }
  if (last < tagText.length) out += escapeHtml(tagText.slice(last));
  return out;
}

function highlightHtml(code: string): string {
  const re =
    /(<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!DOCTYPE[^>]*>|<\/?[A-Za-z][A-Za-z0-9:._-]*(?:\s+[^<>]*)?\/?>)/gi;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('<!--')) {
      out += wrap('syn-comment', tok);
    } else if (/^<!DOCTYPE/i.test(tok)) {
      out += wrap('syn-keyword', tok);
    } else if (/^<script\b/i.test(tok)) {
      const openEnd = tok.indexOf('>') + 1;
      const closeStart = tok.toLowerCase().lastIndexOf('</script>');
      if (openEnd > 0 && closeStart >= openEnd) {
        out +=
          highlightHtmlTagBody(tok.slice(0, openEnd)) +
          highlightCLike(tok.slice(openEnd, closeStart), 'ts') +
          highlightHtmlTagBody(tok.slice(closeStart));
      } else {
        out += highlightHtmlTagBody(tok);
      }
    } else if (/^<style\b/i.test(tok)) {
      const openEnd = tok.indexOf('>') + 1;
      const closeStart = tok.toLowerCase().lastIndexOf('</style>');
      if (openEnd > 0 && closeStart >= openEnd) {
        out +=
          highlightHtmlTagBody(tok.slice(0, openEnd)) +
          highlightCss(tok.slice(openEnd, closeStart)) +
          highlightHtmlTagBody(tok.slice(closeStart));
      } else {
        out += highlightHtmlTagBody(tok);
      }
    } else {
      out += highlightHtmlTagBody(tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightYamlOrEnv(code: string, isYaml: boolean): string {
  return code
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      if (!trimmed) return escapeHtml(line);
      if (trimmed.startsWith('#') || (!isYaml && trimmed.startsWith(';'))) {
        return wrap('syn-comment', line);
      }
      if (!isYaml && trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return wrap('syn-keyword', line);
      }
      const sepMatch = isYaml
        ? line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/)
        : line.match(/^(\s*(?:export\s+)?)([A-Za-z0-9_.-]+)(\s*=\s*)(.*)$/);
      if (!sepMatch) {
        return escapeHtml(line);
      }
      const [, indent, key, sep, rest] = sepMatch;
      let valHtml = '';
      // Split inline comment when preceded by whitespace
      const commentIdx = rest.search(/\s+#/);
      const valPart = commentIdx >= 0 ? rest.slice(0, commentIdx) : rest;
      const commentPart = commentIdx >= 0 ? rest.slice(commentIdx) : '';
      const vTrim = valPart.trim();
      if (!vTrim) {
        valHtml = escapeHtml(valPart);
      } else if (
        (vTrim.startsWith('"') && vTrim.endsWith('"')) ||
        (vTrim.startsWith("'") && vTrim.endsWith("'"))
      ) {
        valHtml = wrap('syn-string', valPart);
      } else if (/^(?:true|false|null|yes|no|~|-?\d+(?:\.\d+)?)$/i.test(vTrim)) {
        valHtml = wrap('syn-number', valPart);
      } else {
        valHtml = escapeHtml(valPart).replace(
          /(\$\{[^}]+\})/g,
          '<span class="syn-var">$1</span>'
        );
      }
      const commentHtml = commentPart ? wrap('syn-comment', commentPart) : '';
      return escapeHtml(indent) + wrap('syn-key', key) + escapeHtml(sep) + valHtml + commentHtml;
    })
    .join('\n');
}

function highlightShell(code: string): string {
  const re =
    /(#[^\n]*|^\s*REM\b[^\n]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\b[A-Za-z_][A-Za-z0-9_]*\b)/gim;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('#') || /^\s*rem\b/i.test(tok)) {
      out += wrap('syn-comment', tok);
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      out += wrap('syn-string', tok);
    } else if (tok.startsWith('$') || tok.startsWith('%')) {
      out += wrap('syn-var', tok);
    } else if (SHELL_KEYWORDS.has(tok.toLowerCase())) {
      out += wrap('syn-keyword', tok);
    } else {
      out += escapeHtml(tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightMarkdown(code: string): string {
  return code
    .split('\n')
    .map((line) => {
      if (/^\s*#{1,6}\s/.test(line)) return wrap('syn-keyword', line);
      if (/^\s*```/.test(line)) return wrap('syn-comment', line);
      if (/^\s*>/.test(line)) return wrap('syn-comment', line);
      let escaped = escapeHtml(line);
      escaped = escaped.replace(/(`[^`]+`)/g, '<span class="syn-string">$1</span>');
      escaped = escaped.replace(/(\*\*[^*]+\*\*)/g, '<span class="syn-key">$1</span>');
      return escaped;
    })
    .join('\n');
}

const MAX_HIGHLIGHT_CHARS = 220_000;

export function highlightCodeToHtml(code: string, lang: SyntaxLang): string {
  if (!code) return '';
  // Normalize CRLF / standalone CR to LF so regexes never wrap a trailing '\r'
  // inside a <span> before '\n' (which HTML parsers convert into an extra blank line).
  const normalized = code.includes('\r') ? code.replace(/\r\n?/g, '\n') : code;
  if (lang === 'plain' || normalized.length > MAX_HIGHLIGHT_CHARS) {
    return escapeHtml(normalized);
  }
  switch (lang) {
    case 'sql':
      return highlightSql(normalized);
    case 'js':
    case 'ts':
    case 'java':
    case 'rust':
    case 'go':
      return highlightCLike(normalized, lang);
    case 'python':
      return highlightPython(normalized);
    case 'json':
      return highlightJson(normalized);
    case 'css':
      return highlightCss(normalized);
    case 'html':
      return highlightHtml(normalized);
    case 'yaml':
      return highlightYamlOrEnv(normalized, true);
    case 'env':
      return highlightYamlOrEnv(normalized, false);
    case 'shell':
      return highlightShell(normalized);
    case 'markdown':
      return highlightMarkdown(normalized);
    default:
      return escapeHtml(normalized);
  }
}
