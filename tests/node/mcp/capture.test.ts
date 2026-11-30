/**
 * `capture_upload` (spec T4 / S1, S2c): the one tool that carries bytes.
 *
 * The v1 capture endpoint accepts either multipart (a file) or JSON with a
 * base64 data URL. Both are covered here, including the content type that
 * travels with the bytes, because a wrong `type` would make the inbox extract
 * nothing and fail silently in the app.
 */
import {
  BASE_URL,
  TOKEN,
  apiErrorResponse,
  callTool,
  connectTestClient,
  jsonResponse,
  recordRequests,
} from './support/harness';

import type { OpenCaptureFile } from '@/mcp/src/capture';
import { createFintecServer } from '@/mcp/src/server';

const CAPTURE_RESPONSE = {
  capture: {
    id: 'capture-1',
    kind: 'image',
    source: 'terminal',
    status: 'received',
  },
};

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('capture_upload', () => {
  let client: Awaited<ReturnType<typeof connectTestClient>>;

  afterEach(async () => {
    await client?.close();
  });

  async function start(
    handler: Parameters<typeof recordRequests>[0] = () =>
      jsonResponse(CAPTURE_RESPONSE, 201),
    openFile?: OpenCaptureFile
  ) {
    const recorder = recordRequests(handler);
    const server = createFintecServer({
      config: { apiUrl: BASE_URL, token: TOKEN },
      fetchImpl: recorder.fetchImpl,
      openFile,
    });
    client = await connectTestClient(server);
    return recorder;
  }

  it('uploads a file as multipart with its content type and filename', async () => {
    const opened: Array<{ path: string; mimeType: string }> = [];
    const openFile: OpenCaptureFile = async (path, mimeType) => {
      opened.push({ path, mimeType });
      return new Blob(['receipt-bytes'], { type: mimeType });
    };
    const recorder = await start(undefined, openFile);

    const result = await callTool(client, 'capture_upload', {
      path: '/tmp/receipt.png',
      note: 'la compra del mercado',
      source: 'terminal',
    });

    expect(result.isError).toBe(false);
    expect(result.data).toEqual(CAPTURE_RESPONSE);
    expect(opened).toEqual([
      { path: '/tmp/receipt.png', mimeType: 'image/png' },
    ]);

    const request = recorder.requests[0];
    expect(request.method).toBe('POST');
    expect(new URL(request.url).pathname).toBe('/api/v1/captures');
    expect(request.headers['idempotency-key']).toMatch(UUID_V4);
    // fetch must set the multipart boundary itself; a hardcoded
    // content-type would drop the boundary and the API would reject the body.
    expect(request.headers['content-type']).toBeUndefined();

    const form = request.form;
    expect(form).toBeInstanceOf(FormData);
    const image = form!.get('image');
    expect(image).toBeInstanceOf(Blob);
    expect((image as File).type).toBe('image/png');
    expect((image as File).name).toBe('receipt.png');
    expect(await (image as Blob).text()).toBe('receipt-bytes');
    expect(form!.get('note')).toBe('la compra del mercado');
    expect(form!.get('source')).toBe('terminal');
  });

  it('uploads audio into the audio field', async () => {
    const openFile: OpenCaptureFile = async (_path, mimeType) =>
      new Blob(['audio-bytes'], { type: mimeType });
    const recorder = await start(undefined, openFile);

    const result = await callTool(client, 'capture_upload', {
      path: '/tmp/note.m4a',
    });

    expect(result.isError).toBe(false);
    const audio = recorder.requests[0].form!.get('audio');
    expect(audio).toBeInstanceOf(Blob);
    expect((audio as File).type).toBe('audio/mp4');
    expect((audio as File).name).toBe('note.m4a');
  });

  it('rejects an unsupported file type before any request', async () => {
    const recorder = await start();

    const result = await callTool(client, 'capture_upload', {
      path: '/tmp/statement.pdf',
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Unsupported capture file type');
    expect(recorder.requests).toHaveLength(0);
  });

  it('sends base64 media as a JSON data url', async () => {
    const recorder = await start();

    const result = await callTool(client, 'capture_upload', {
      base64: 'aGVsbG8=',
      mimeType: 'image/png',
    });

    expect(result.isError).toBe(false);
    const request = recorder.requests[0];
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers['idempotency-key']).toMatch(UUID_V4);
    expect(request.json).toEqual({ image: 'data:image/png;base64,aGVsbG8=' });
  });

  it('sends a text note as JSON', async () => {
    const recorder = await start();

    const result = await callTool(client, 'capture_upload', {
      text: 'gasté 20 en el mercado',
      note: 'dictado',
    });

    expect(result.isError).toBe(false);
    expect(recorder.requests[0].json).toEqual({
      text: 'gasté 20 en el mercado',
      note: 'dictado',
    });
  });

  it('rejects a capture without bytes or text', async () => {
    const recorder = await start();

    const result = await callTool(client, 'capture_upload', {});

    expect(result.isError).toBe(true);
    expect(result.text).toContain('exactly one of');
    expect(recorder.requests).toHaveLength(0);
  });

  it('reuses a caller-supplied idempotency key for a replayed upload', async () => {
    const openFile: OpenCaptureFile = async (_path, mimeType) =>
      new Blob(['bytes'], { type: mimeType });
    const recorder = await start(undefined, openFile);

    await callTool(client, 'capture_upload', {
      path: '/tmp/receipt.png',
      idempotencyKey: 'capture-retry-key-0001',
    });

    expect(recorder.requests[0].headers['idempotency-key']).toBe(
      'capture-retry-key-0001'
    );
  });

  it('surfaces a 400 from the inbox as a tool error with the API message', async () => {
    await start(() =>
      apiErrorResponse(
        400,
        'VALIDATION_ERROR',
        'image exceeds the 10485760 byte limit'
      )
    );

    const result = await callTool(client, 'capture_upload', {
      base64: 'aGVsbG8=',
      mimeType: 'image/png',
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe('image exceeds the 10485760 byte limit');
  });
});
