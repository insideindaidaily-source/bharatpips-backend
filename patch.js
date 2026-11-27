const fs = require('fs');

const [mode, filePath, markerOrAnchor, ...rest] = process.argv.slice(2);
const payload = rest.join(' ');

if (!mode || !filePath || !markerOrAnchor) {
  console.log('Usage:');
  console.log('  node patch.js replace <file> <BLOCK_NAME> "<new content>"');
  console.log('  node patch.js after <file> "<anchor line>" "<new content>"');
  console.log('  node patch.js remove <file> <BLOCK_NAME>');
  process.exit(1);
}

let src = fs.readFileSync(filePath, 'utf8');

if (mode === 'replace') {
  const startTag = `// >>> BLOCK:${markerOrAnchor}`;
  const endTag = `// <<< BLOCK:${markerOrAnchor}`;
  const s = src.indexOf(startTag);
  const e = src.indexOf(endTag);
  if (s === -1 || e === -1 || e < s) {
    console.error('Block markers not found:', markerOrAnchor);
    process.exit(1);
  }
  const before = src.slice(0, s + startTag.length);
  const after = src.slice(e);
  src = `${before}\n${payload}\n${after}`;
} else if (mode === 'after') {
  const idx = src.indexOf(markerOrAnchor);
  if (idx === -1) {
    console.error('Anchor not found:', markerOrAnchor);
    process.exit(1);
  }
  const lineEnd = src.indexOf('\n', idx);
  const pos = lineEnd === -1 ? src.length : lineEnd + 1;
  src = src.slice(0, pos) + payload + '\n' + src.slice(pos);
} else if (mode === 'remove') {
  const startTag = `// >>> BLOCK:${markerOrAnchor}`;
  const endTag = `// <<< BLOCK:${markerOrAnchor}`;
  const s = src.indexOf(startTag);
  const e = src.indexOf(endTag);
  if (s === -1 || e === -1 || e < s) {
    console.error('Block markers not found:', markerOrAnchor);
    process.exit(1);
  }
  src = src.slice(0, s) + src.slice(e + endTag.length);
} else {
  console.error('Unknown mode:', mode);
  process.exit(1);
}

fs.writeFileSync(filePath, src, 'utf8');
console.log(`Patched (${mode}) -> ${filePath}`);
