/**
 * @jest-environment node
 */
import { assertMultipartShare, toShareCaptureBody } from '@/app/share/payload';

function dataUrlBytes(value: unknown): Uint8Array {
  const url = String(value);
  const base64 = url.slice(url.indexOf(',') + 1);
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

describe('toShareCaptureBody', () => {
  it('turns a shared image into the canonical inbox body', async () => {
    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([1, 2, 3])], 'captura.png', {
        type: 'image/png',
      })
    );
    form.set('title', 'Almuerzo');
    form.set('text', 'Pagado con débito');

    const body = await toShareCaptureBody(form);

    expect(body.source).toBe('share');
    expect(body.kind).toBeUndefined();
    expect(typeof body.image).toBe('string');
    expect(dataUrlBytes(body.image)).toEqual(new Uint8Array([1, 2, 3]));
    expect(body.note).toBe('Almuerzo');
    expect(body.audio).toBeUndefined();
    expect(body.text).toBeUndefined();
  });

  it('accepts an audio file', async () => {
    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([7])], 'nota.m4a', { type: 'audio/x-m4a' })
    );

    const body = await toShareCaptureBody(form);

    expect(typeof body.audio).toBe('string');
    expect(body.image).toBeUndefined();
  });

  it('maps a text-only share to the text field, preferring text over title', async () => {
    const form = new FormData();
    form.set('title', 'Taxi');
    form.set('text', 'Taxi 8 dólares');

    const body = await toShareCaptureBody(form);

    expect(body.text).toBe('Taxi 8 dólares');
    expect(body.source).toBe('share');
  });

  it('falls back to the title when the share carries no text', async () => {
    const form = new FormData();
    form.set('title', 'Café 3 dólares');

    expect((await toShareCaptureBody(form)).text).toBe('Café 3 dólares');
  });

  it('rejects an empty share', async () => {
    await expect(toShareCaptureBody(new FormData())).rejects.toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR', statusCode: 400 })
    );
  });

  it('rejects more than one file instead of silently dropping one', async () => {
    const form = new FormData();
    form.append(
      'files',
      new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })
    );
    form.append(
      'files',
      new File([new Uint8Array([2])], 'b.png', { type: 'image/png' })
    );

    await expect(toShareCaptureBody(form)).rejects.toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR', statusCode: 400 })
    );
  });

  it('rejects a mime type the captures bucket does not store', async () => {
    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([1])], 'dibujo.svg', {
        type: 'image/svg+xml',
      })
    );

    await expect(toShareCaptureBody(form)).rejects.toThrow(
      expect.objectContaining({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        statusCode: 415,
      })
    );
  });

  it('rejects a file whose type is unknown', async () => {
    const form = new FormData();
    form.set('files', new File([new Uint8Array([1])], 'raro.bin'));

    await expect(toShareCaptureBody(form)).rejects.toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_MEDIA_TYPE' })
    );
  });

  it('rejects an empty file', async () => {
    const form = new FormData();
    form.set('files', new File([], 'vacio.png', { type: 'image/png' }));

    await expect(toShareCaptureBody(form)).rejects.toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' })
    );
  });

  it('rejects text longer than the inbox cap', async () => {
    const form = new FormData();
    form.set('text', 'x'.repeat(4001));

    await expect(toShareCaptureBody(form)).rejects.toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' })
    );
  });

  it('truncates the note instead of failing the share', async () => {
    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([1])], 'captura.png', { type: 'image/png' })
    );
    form.set('text', 'y'.repeat(5000));

    const body = await toShareCaptureBody(form);

    expect(String(body.note)).toHaveLength(4000);
  });

  it('ignores ownership and source fields sent by the client', async () => {
    const form = new FormData();
    form.set(
      'files',
      new File([new Uint8Array([1])], 'captura.png', { type: 'image/png' })
    );
    form.set('source', 'gmail');
    form.set('user_id', 'someone-else');
    form.set('userId', 'someone-else');

    const body = await toShareCaptureBody(form);

    expect(body.source).toBe('share');
    expect(body.user_id).toBeUndefined();
    expect(body.userId).toBeUndefined();
  });
});

describe('assertMultipartShare', () => {
  it('accepts a multipart content type with a boundary', () => {
    expect(() =>
      assertMultipartShare('multipart/form-data; boundary=----x')
    ).not.toThrow();
  });

  it('rejects any other content type with a typed error', () => {
    expect(() => assertMultipartShare('application/json')).toThrow(
      expect.objectContaining({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        statusCode: 415,
      })
    );
    expect(() => assertMultipartShare(null)).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_MEDIA_TYPE' })
    );
  });
});
