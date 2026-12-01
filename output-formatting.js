(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WordExplainerOutputFormatting = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function isRedundantEnglishStatus(line) {
    const plain = String(line || '').replace(/\*\*/g, '').trim();
    return /^(?:语言|Language)\s*[：:]\s*(?:英语|英文|English)(?:\s*[（(][^\n]*[)）])?\s*$/iu.test(plain);
  }

  function normalizeTranslationLabel(line) {
    const match = String(line || '').match(/^\*\*(译文|Explanation|Translation)([：:])\s*(.+)\*\*\s*$/iu);
    if (!match) return null;
    return [`**${match[1]}${match[2]}**`, match[3]];
  }

  function normalizeExplanationMarkdown(markdown, inputType) {
    const lines = String(markdown || '').replace(/\r/g, '').split('\n');
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
    if (lines.length > 0 && isRedundantEnglishStatus(lines[0])) {
      lines.shift();
      while (lines.length > 0 && !lines[0].trim()) lines.shift();
    }

    if (inputType !== 'PASSAGE') return lines.join('\n');

    const normalized = [];
    let insideTranslation = false;
    for (const line of lines) {
      const splitLabel = normalizeTranslationLabel(line);
      if (splitLabel) {
        normalized.push(splitLabel[0], splitLabel[1]);
        insideTranslation = true;
        continue;
      }

      if (/^\*\*(?:译文|Explanation|Translation)[：:]\*\*\s*$/iu.test(line.trim())) {
        insideTranslation = true;
        normalized.push(line);
        continue;
      }

      if (insideTranslation && (/^\s*[-*]\s+/u.test(line) || /^\*\*(?:可能的 OCR 错误|Possible OCR error|词汇|Vocabulary|语法|Grammar)[：:]\*\*/iu.test(line.trim()))) {
        insideTranslation = false;
      }

      const boldParagraph = insideTranslation ? line.match(/^\s*\*\*(.+)\*\*\s*$/u) : null;
      normalized.push(boldParagraph ? boldParagraph[1] : line);
    }
    return normalized.join('\n');
  }

  function classifyInput(text) {
    const normalized = text.trim();
    const wordCandidate = normalized.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}'’\-]+$/gu, '');
    if (wordCandidate && /^[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*$/u.test(wordCandidate)) return 'WORD';

    const wordCount = (normalized.match(/[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu) || []).length;
    const hasSentenceEnding = /[.!?。！？](?:[\s”’"')\]]|$)/u.test(normalized);
    if (wordCount > 0 && wordCount <= 8 && !hasSentenceEnding && !normalized.includes('\n')) return 'PHRASE';
    return 'PASSAGE';
  }


  function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 行内格式：先把行内代码换成占位符，避免代码里的 * 被当成粗体或斜体。
  function renderInline(escapedLine) {
    const codeSpans = [];
    let html = escapedLine.replace(/`([^`]+)`/g, (_, code) => {
      codeSpans.push(code);
      return `\u0000${codeSpans.length - 1}\u0000`;
    });
    html = html.replace(/\*\*(?=\S)(.+?)\*\*/g, '<strong>$1</strong>');
    // 斜体两侧不能是字母数字或空格，"2 * 3 * 4" 和 "a*b" 不会被误判。
    html = html.replace(/(^|[^\p{L}\p{N}*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\p{L}\p{N}*])/gu, '$1<em>$2</em>');
    return html.replace(/\u0000(\d+)\u0000/g, (_, index) => `<code>${codeSpans[Number(index)]}</code>`);
  }

  function splitTableRow(line) {
    return line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  }

  function parseMarkdown(md) {
    const lines = escapeHtml(String(md || '').replace(/\r/g, '')).split('\n');
    const result = [];
    let listType = null;
    let pendingBreak = false;

    const closeList = () => {
      if (listType) result.push(`</${listType}>`);
      listType = null;
    };
    // 空行只表示“这里分段”：给下一块加一点上边距，不再插入 <br>，避免模型习惯性空行造成大片空白。
    const push = (html) => {
      const gap = pendingBreak && result.length > 0;
      pendingBreak = false;
      result.push(gap ? html.replace(/^<(\w+)( class="([^"]*)")?/, (_, tag, __, cls) => `<${tag} class="${cls ? `${cls} ` : ''}we-gap"`) : html);
    };

    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();

      if (trimmed === '') {
        closeList();
        pendingBreak = result.length > 0;
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        closeList();
        pendingBreak = false;
        result.push('<hr>');
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        closeList();
        const level = headingMatch[1].length;
        push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
        continue;
      }

      // 表格：表头行 + 分隔行 + 数据行。
      const separator = lines[index + 1]?.trim() || '';
      if (/^\|.*\|$/.test(trimmed) && /^\|[\s:|-]+\|$/.test(separator) && separator.includes('-')) {
        closeList();
        const headers = splitTableRow(trimmed);
        const rows = [];
        index += 2;
        while (index < lines.length && /^\|.*\|$/.test(lines[index].trim())) {
          rows.push(splitTableRow(lines[index].trim()));
          index += 1;
        }
        index -= 1;
        push('<table><thead><tr>'
          + headers.map((cell) => `<th>${renderInline(cell)}</th>`).join('')
          + '</tr></thead><tbody>'
          + rows.map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`).join('')
          + '</tbody></table>');
        continue;
      }

      const bulletMatch = trimmed.match(/^[-*+•]\s+(.*)$/);
      const orderedMatch = bulletMatch ? null : trimmed.match(/^\d{1,3}[.)]\s+(.*)$/);
      if (bulletMatch || orderedMatch) {
        const type = bulletMatch ? 'ul' : 'ol';
        if (listType !== type) {
          closeList();
          push(`<${type}>`);
          listType = type;
        }
        result.push(`<li>${renderInline((bulletMatch || orderedMatch)[1])}</li>`);
        continue;
      }

      closeList();
      const inline = renderInline(trimmed);
      // “本句”义项是有上下文时最重要的一行，单独加样式突出。
      const inContext = /^<strong>(?:本句[：:]|In context:)<\/strong>/i.test(inline);
      push(inContext ? `<p class="we-in-context">${inline}</p>` : `<p>${inline}</p>`);
    }

    closeList();
    return result.join('');
  }

  return {
    classifyInput,
    parseMarkdown,
    isRedundantEnglishStatus,
    normalizeExplanationMarkdown,
  };
});
