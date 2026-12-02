const fs = require('fs');
const os = require('os');
const path = require('path');

describe('OfficeParser v8 PPTX slide counting', () => {
  let tempDir;

  afterEach(() => {
    jest.resetModules();
    jest.dontMock('officeparser');
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    tempDir = null;
  });

  test('counts actual slide nodes from the OfficeParser AST', async () => {
    const parseOffice = jest.fn().mockResolvedValue({
      content: [
        { type: 'slide', content: [] },
        { type: 'slide', content: [] },
        { type: 'image', content: [] },
        { type: 'slide', content: [] },
        { type: 'slide', content: [] }
      ]
    });
    jest.doMock('officeparser', () => ({ parseOffice }));

    const { getPageCount } = require('../src/modules/upload/upload.service');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'printgo-pptx-v8-'));
    const localPath = path.join(tempDir, 'presentation.pptx');
    fs.writeFileSync(localPath, Buffer.from('PK\\u0003\\u0004'));

    const pages = await getPageCount(
      'https://files.example.test/presentation.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      false,
      1,
      localPath
    );

    expect(pages).toBe(4);
    expect(parseOffice).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(parseOffice.mock.calls[0][0])).toBe(true);
  });

  test('returns the safe one-slide fallback when the AST has no slide nodes', async () => {
    const parseOffice = jest.fn().mockResolvedValue({ content: [{ type: 'paragraph' }] });
    jest.doMock('officeparser', () => ({ parseOffice }));

    const { getPageCount } = require('../src/modules/upload/upload.service');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'printgo-pptx-v8-'));
    const localPath = path.join(tempDir, 'empty-presentation.pptx');
    fs.writeFileSync(localPath, Buffer.from('PK\\u0003\\u0004'));

    const pages = await getPageCount(
      'https://files.example.test/empty-presentation.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      false,
      1,
      localPath
    );

    expect(pages).toBe(1);
  });
});
