export const START_MARKER = '<!-- vibecompass:start - managed by VibeCompass, do not edit -->';
export const END_MARKER = '<!-- vibecompass:end -->';

export function renderManagedBlock(content) {
  const trimmed = content.trim();
  return `${START_MARKER}\n${trimmed}\n${END_MARKER}\n`;
}

export function applyManagedBlock(existingContent, generatedContent, options = {}) {
  const block = renderManagedBlock(generatedContent);

  if (existingContent === null) {
    return {
      status: 'create',
      content: block,
      warning: null,
    };
  }

  const startIndex = existingContent.indexOf(START_MARKER);
  const endIndex = existingContent.indexOf(END_MARKER);

  if (startIndex === -1 && endIndex === -1) {
    if (options.adoptExisting) {
      const separator = existingContent === '' || existingContent.endsWith('\n') ? '' : '\n';
      return {
        status: 'adopt',
        content: `${existingContent}${separator}${block}`,
        warning: null,
      };
    }

    return {
      status: 'warning',
      content: existingContent,
      warning: 'Existing file has no VibeCompass managed markers; left untouched.',
    };
  }

  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    return {
      status: 'warning',
      content: existingContent,
      warning: 'Existing file has incomplete VibeCompass managed markers; left untouched.',
    };
  }

  const before = existingContent.slice(0, startIndex);
  const rawAfter = existingContent.slice(endIndex + END_MARKER.length);
  // The new block ends in its own line break, so the line break that ended
  // the old block, which starts the text after it, is dropped: the gap
  // between the block and what follows stays as it was, and a second write
  // is byte-identical. Keeping it added one blank line per write (D-431
  // item 6). Spaces or tabs before that line break, on the end marker's own
  // line, go with it (pass 1, R1.10). With nothing after the block, the file
  // ends with the block.
  const after = rawAfter.trim() === '' ? '' : rawAfter.replace(/^[ \t]*\r?\n/, '');
  const beforeSeparator = before === '' || before.endsWith('\n') ? '' : '\n';

  return {
    status: 'update',
    content: `${before}${beforeSeparator}${block}${after}`,
    warning: null,
  };
}
