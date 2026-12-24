import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  NetworkSniffer,
  RPC_EVENT_MAP,
  parseBatchExecute,
  parseWebChannel,
  stripAntiXssiPrefix,
  waitForMediaUrls,
  waitForRpc,
} from '../../src/browser/network-sniffer.js';

function createMockPage() {
  return new EventEmitter();
}

function createMockResponse(url, textOrError) {
  return {
    url: () => url,
    text: async () => {
      if (textOrError instanceof Error) {
        throw textOrError;
      }
      return textOrError;
    },
  };
}

describe('network-sniffer', () => {
  it('strips anti-XSSI prefix and parses multi-chunk batchexecute frames for all 10 RPC IDs', () => {
    assert.equal(stripAntiXssiPrefix(")]}'\n[[1]]"), '[[1]]');
    assert.equal(stripAntiXssiPrefix(")]}'\r\n\n[[2]]"), '[[2]]');

    const rpcPayloads = {
      o30O0e: { email: 'user@example.com', tier: 'pro' },
      nzlxg: { credits: 1200 },
      yBhWQ: { models: ['imagen-3', 'veo-2'] },
      HTrJv: { catalog: [{ id: 'veo-2' }] },
      UpteDb: { projects: [{ id: 'proj-1', title: 'Demo' }] },
      jHPbke: { projectId: 'proj-2' },
      Zzl0ze: { voices: [{ id: 'voice-1', name: 'Studio' }] },
      vrrFtb: { workflowId: 'wf-1', status: 'COMPLETED' },
      bOKtO: { results: [{ url: 'https://lh3.googleusercontent.com/asb/img-1' }] },
      as29s: { media: [{ url: 'https://flow.google.com/asb/vid-1' }] },
    };

    const chunk1 = JSON.stringify([
      ['wrb.fr', 'o30O0e', JSON.stringify(rpcPayloads.o30O0e), null, null, null, 'generic'],
      ['wrb.fr', 'nzlxg', JSON.stringify(rpcPayloads.nzlxg), null, null, null, 'generic'],
      ['wrb.fr', 'yBhWQ', JSON.stringify(rpcPayloads.yBhWQ), null, null, null, 'generic'],
      ['wrb.fr', 'HTrJv', JSON.stringify(rpcPayloads.HTrJv), null, null, null, 'generic'],
      ['wrb.fr', 'UpteDb', JSON.stringify(rpcPayloads.UpteDb), null, null, null, 'generic'],
    ]);
    const chunk2 = JSON.stringify([
      ['di', 42],
      ['af.httprm', 42, '999', 1],
    ]);
    const chunk3 = JSON.stringify([
      ['wrb.fr', 'jHPbke', JSON.stringify(rpcPayloads.jHPbke), null, null, null, 'generic'],
      ['wrb.fr', 'Zzl0ze', JSON.stringify(rpcPayloads.Zzl0ze), null, null, null, 'generic'],
      ['wrb.fr', 'vrrFtb', JSON.stringify(rpcPayloads.vrrFtb), null, null, null, 'generic'],
      ['wrb.fr', 'bOKtO', JSON.stringify(rpcPayloads.bOKtO), null, null, null, 'generic'],
      ['wrb.fr', 'as29s', JSON.stringify(rpcPayloads.as29s), null, null, null, 'generic'],
    ]);

    const body = [
      ")]}'",
      String(chunk1.length),
      chunk1,
      String(chunk2.length),
      chunk2,
      String(chunk3.length),
      chunk3,
    ].join('\n');

    const frames = parseBatchExecute(body);
    assert.equal(frames.length, 10);

    for (const frame of frames) {
      assert.equal(frame.type, RPC_EVENT_MAP[frame.rpcId]);
      assert.deepEqual(frame.payload, rpcPayloads[frame.rpcId]);
    }
  });

  it('emits typed events and records latest RPCs on page response', async () => {
    const page = createMockPage();
    const sniffer = new NetworkSniffer(page);
    const seenTyped = [];
    const seenRpc = [];

    sniffer.on('profile', (evt) => seenTyped.push(evt));
    sniffer.on('credits', (evt) => seenTyped.push(evt));
    sniffer.on('rpc', (evt) => seenRpc.push(evt.rpcId));

    const chunk = JSON.stringify([
      ['wrb.fr', 'o30O0e', JSON.stringify({ email: 'flow@example.com' }), null, null, null, 'generic'],
      ['wrb.fr', 'nzlxg', JSON.stringify({ remaining: 850 }), null, null, null, 'generic'],
    ]);
    const response = createMockResponse(
      'https://labs.google/fx/_/LabsUi/data/batchexecute?rpcids=o30O0e%2Cnzlxg',
      `)]}'\n${chunk.length}\n${chunk}\n`,
    );

    page.emit('response', response);
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(seenRpc, ['o30O0e', 'nzlxg']);
    assert.equal(seenTyped.length, 2);
    assert.equal(seenTyped[0].type, 'profile');
    assert.deepEqual(seenTyped[0].payload, { email: 'flow@example.com' });
    assert.equal(sniffer.getLatestRpc('nzlxg')?.payload?.remaining, 850);
    assert.equal(sniffer.getRpcHistory('o30O0e').length, 1);

    sniffer.detach();
  });

  it('observes aisandbox-pa-webchannel stream chunks and tracks /asb/ media URLs', async () => {
    const page = createMockPage();
    const sniffer = new NetworkSniffer(page);
    const webChannelEvents = [];
    const mediaEvents = [];

    sniffer.on('webchannel:chunk', (evt) => webChannelEvents.push(evt.chunk));
    sniffer.on('media:url', (evt) => mediaEvents.push(evt));

    const wcBody = [
      ")]}'",
      '45',
      JSON.stringify([[1, { status: 'STREAMING', progress: 0.5 }]]),
      '92',
      JSON.stringify([[2, { status: 'DONE', url: 'https://lh3.googleusercontent.com/asb/asset-123?w=1024' }]]),
    ].join('\n');

    page.emit(
      'response',
      createMockResponse('https://aisandbox-pa-webchannel.clients6.google.com/v1/stream', wcBody),
    );
    await new Promise((resolve) => setImmediate(resolve));

    page.emit(
      'response',
      createMockResponse('https://flow.google.com/asb/video-456.mp4', new Error('binary ignored')),
    );
    // Duplicate URL should be deduplicated
    page.emit(
      'response',
      createMockResponse('https://flow.google.com/asb/video-456.mp4', ''),
    );

    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(webChannelEvents.length, 2);
    assert.equal(sniffer.getWebChannelChunks().length, 2);
    assert.deepEqual(parseWebChannel(wcBody).length, 2);

    assert.deepEqual(sniffer.getMediaUrls(), [
      'https://lh3.googleusercontent.com/asb/asset-123?w=1024',
      'https://flow.google.com/asb/video-456.mp4',
    ]);
    assert.equal(mediaEvents.length, 2);

    sniffer.clearMediaUrls();
    assert.deepEqual(sniffer.getMediaUrls(), []);
    sniffer.detach();
  });

  it('supports waitForRpc with predicate filtering and timeout', async () => {
    const page = createMockPage();
    const sniffer = new NetworkSniffer(page);

    const pending = waitForRpc(
      sniffer,
      'vrrFtb',
      (payload) => payload?.workflowId === 'wf-2' && payload?.status === 'SUCCEEDED',
      2000,
    );

    const nonMatching = JSON.stringify([
      ['wrb.fr', 'vrrFtb', JSON.stringify({ workflowId: 'wf-2', status: 'RUNNING' })],
    ]);
    const matching = JSON.stringify([
      ['wrb.fr', 'vrrFtb', JSON.stringify({ workflowId: 'wf-2', status: 'SUCCEEDED' })],
    ]);

    page.emit(
      'response',
      createMockResponse('https://labs.google/fx/_/LabsUi/data/batchexecute', `)]}'\n${nonMatching}`),
    );
    page.emit(
      'response',
      createMockResponse('https://labs.google/fx/_/LabsUi/data/batchexecute', `)]}'\n${matching}`),
    );

    const result = await pending;
    assert.equal(result.rpcId, 'vrrFtb');
    assert.equal(result.type, 'workflow_status');
    assert.equal(result.payload.status, 'SUCCEEDED');

    await assert.rejects(
      () => sniffer.waitForRpc('bOKtO', () => true, 30),
      (err) => err.code === 'SNIFFER_TIMEOUT',
    );

    sniffer.detach();
  });

  it('supports waitForMediaUrls for async arrival, immediate resolution, and timeout', async () => {
    const page = createMockPage();
    const sniffer = new NetworkSniffer(page);

    const waiting = waitForMediaUrls(sniffer, 2000);

    const payload = JSON.stringify({
      mediaUrl: 'https://lh3.googleusercontent.com/asb/render-999',
    });
    const frame = JSON.stringify([['wrb.fr', 'as29s', payload]]);
    page.emit(
      'response',
      createMockResponse('https://labs.google/fx/_/LabsUi/data/batchexecute', `)]}'\n${frame}`),
    );

    const urls = await waiting;
    assert.deepEqual(urls, ['https://lh3.googleusercontent.com/asb/render-999']);

    // Already present resolves immediately
    const immediate = await sniffer.waitForMediaUrls(100);
    assert.deepEqual(immediate, ['https://lh3.googleusercontent.com/asb/render-999']);

    sniffer.clearMediaUrls();
    await assert.rejects(
      () => sniffer.waitForMediaUrls(30),
      (err) => err.code === 'SNIFFER_TIMEOUT',
    );

    sniffer.detach();
  });

  it('ignores aborted response.text() errors and stops listening after detach()', async () => {
    const page = createMockPage();
    const sniffer = new NetworkSniffer(page);

    page.emit(
      'response',
      createMockResponse(
        'https://labs.google/fx/_/LabsUi/data/batchexecute',
        new Error('Target page, context or browser has been closed'),
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sniffer.getLatestRpc('o30O0e'), null);

    sniffer.detach();

    const chunk = JSON.stringify([['wrb.fr', 'o30O0e', JSON.stringify({ email: 'after@detach.com' })]]);
    page.emit(
      'response',
      createMockResponse('https://labs.google/fx/_/LabsUi/data/batchexecute', `)]}'\n${chunk}`),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sniffer.getLatestRpc('o30O0e'), null);
  });
});
