// node docs.test.js -> "docs ok"
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const docs = require('./docs');

// a minimal zip (what a .docx is), one deflated file
function zip(name, text) {
  const data = zlib.deflateRawSync(Buffer.from(text)), n = Buffer.from(name), size = Buffer.byteLength(text);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(0, 42);
  const off = 30 + n.length + data.length, end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([local, n, data, central, n, end]);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jdocs-'));
  fs.writeFileSync(path.join(dir, 'memoria.docx'), zip('word/document.xml',
    '<w:document><w:p><w:r><w:t>Terreno de 4 200 m&#178;</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">pendiente 18 % &amp; vista</w:t></w:r></w:p></w:document>'));
  fs.writeFileSync(path.join(dir, 'notas.txt'), 'hola');
  fs.writeFileSync(path.join(dir, 'Estado de cuenta BCP.pdf'), 'x');   // private: never read
  fs.mkdirSync(path.join(dir, 'crack')); fs.writeFileSync(path.join(dir, 'crack', 'readme.txt'), 'x'); // user-excluded folder

  const found = docs.scan([dir], ['crack']).map(f => f.name).sort();
  assert.deepStrictEqual(found, ['memoria.docx', 'notas.txt']);

  const [p] = await docs.extract(path.join(dir, 'memoria.docx'));
  assert.strictEqual(p.text, 'Terreno de 4 200 m²\npendiente 18 % & vista');

  // passages: about 1200 characters, cut at a sentence, each with the page it starts on, nothing lost at the joins
  const sentence = i => `Frase número ${i} sobre la zonificación del proyecto. `;
  const pages = [{ page: 1, text: Array.from({ length: 40 }, (_, i) => sentence(i)).join('') }, { page: 2, text: 'Cuadro de áreas final.' }];
  const c = docs.chunk(pages);
  assert(c.length >= 2 && c.every(x => x.text.length <= 1300), 'sizes');
  assert(c.slice(0, -1).every(x => /\.$/.test(x.text)), 'cut at a sentence');
  for (let i = 0; i < 40; i++) assert(c.some(x => x.text.includes(`número ${i} `)), 'sentence ' + i);
  assert.strictEqual(c[0].page, 1);
  assert(c.some(x => x.page === 2 || x.text.includes('Cuadro de áreas')), 'page 2 kept');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('docs ok');
})().catch(e => { console.error(e); process.exit(1); });
