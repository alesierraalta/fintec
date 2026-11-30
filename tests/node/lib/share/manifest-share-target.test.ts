/**
 * @jest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * The PWA manifest is the only place a browser can learn that FinTec accepts
 * shares. This test pins the contract the share route implements: the POST
 * goes to `/share` as `multipart/form-data` and the media fields are `files`.
 */

interface ShareTargetFile {
  name: string;
  accept: string[];
}

interface ShareTarget {
  action: string;
  method: string;
  enctype: string;
  params: {
    title?: string;
    text?: string;
    files?: ShareTargetFile[];
  };
}

function readManifest(): { share_target?: ShareTarget } {
  const manifestPath = path.join(process.cwd(), 'public', 'manifest.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

describe('PWA manifest share target', () => {
  it('declares the share target the route implements', () => {
    const { share_target: shareTarget } = readManifest();

    expect(shareTarget).toBeDefined();
    expect(shareTarget?.action).toBe('/share');
    expect(shareTarget?.method).toBe('POST');
    expect(shareTarget?.enctype).toBe('multipart/form-data');
  });

  it('accepts title, text and image or audio files', () => {
    const { share_target: shareTarget } = readManifest();

    expect(shareTarget?.params.title).toBe('title');
    expect(shareTarget?.params.text).toBe('text');
    expect(shareTarget?.params.files).toEqual([
      expect.objectContaining({
        name: 'files',
        accept: expect.arrayContaining(['image/*', 'audio/*']),
      }),
    ]);
  });
});
