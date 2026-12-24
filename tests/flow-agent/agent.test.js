import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb } from '../../src/state/db.js';
import { FlowApiError, HTTP_STATUS } from '../../src/state/errors.js';
import {
  createAgentService,
  APPROVAL_EXPIRY_MS,
  MAX_WAIT_MS,
} from '../../src/services/agent.service.js';

const TEST_EMAIL = 'agent-user@example.com';
const TEST_PROJECT = 'proj_alpha';

function createTestHarness(options = {}) {
  const db = initDb(':memory:', { config: false });
  db.accounts.upsert({
    email: TEST_EMAIL,
    status: 'ready',
    is_default: 1,
  });

  let currentTime = options.initialNow ?? 1_700_000_000_000;
  const service = createAgentService({
    db,
    now: () => currentTime,
  });

  return {
    db,
    service,
    advanceTime(ms) {
      currentTime += ms;
    },
  };
}

test('getSettings and updateSettings enforce instructions.length <= 3', async () => {
  const { db, service } = createTestHarness();
  try {
    const initial = await service.getSettings(TEST_EMAIL, TEST_PROJECT);
    assert.equal(initial.approval, 'ask');
    assert.deepEqual(initial.instructions, []);
    assert.ok(Array.isArray(initial.models.image));
    assert.ok(Array.isArray(initial.models.video));
    assert.ok(initial.imageDefaults);
    assert.ok(initial.videoDefaults);

    const updated = await service.updateSettings(TEST_EMAIL, TEST_PROJECT, {
      approval: 'auto',
      instructions: ['Use 16:9', 'Warm lighting', 'Keep audio crisp'],
    });
    assert.equal(updated.approval, 'auto');
    assert.deepEqual(updated.instructions, [
      'Use 16:9',
      'Warm lighting',
      'Keep audio crisp',
    ]);

    await assert.rejects(
      () => service.updateSettings(TEST_EMAIL, TEST_PROJECT, {
        instructions: ['1', '2', '3', '4'],
      }),
      (err) => {
        assert.ok(err instanceof FlowApiError);
        assert.equal(err.code, 'LIMIT_EXCEEDED');
        assert.equal(err.statusCode, HTTP_STATUS.BAD_REQUEST);
        return true;
      },
    );
  } finally {
    db.close();
  }
});

test('createChat returns 202 and sendMessage rejects 409 while turn is running', async () => {
  const { db, service } = createTestHarness();
  try {
    const created = await service.createChat(TEST_EMAIL, {
      projectId: TEST_PROJECT,
      prompt: 'Create a 10s intro clip',
    });

    assert.equal(created.statusCode, 202);
    assert.equal(created.status, 'running');
    assert.ok(created.chatId);

    await assert.rejects(
      () => service.sendMessage(created.chatId, { prompt: 'Second prompt too soon' }),
      (err) => {
        assert.ok(err instanceof FlowApiError);
        assert.equal(err.code, 'TURN_IN_PROGRESS');
        assert.equal(err.statusCode, HTTP_STATUS.CONFLICT);
        return true;
      },
    );

    service.emitChatEvent(created.chatId, 'turn_end', { ok: true });

    const followUp = await service.sendMessage(created.chatId, { prompt: 'Now extend it' });
    assert.equal(followUp.statusCode, 202);
    assert.equal(followUp.status, 'running');
  } finally {
    db.close();
  }
});

test('streamChat replays SQLite sse_events from after=<id> then streams live events until turn_end', async () => {
  const { db, service } = createTestHarness();
  try {
    const { chatId } = await service.createChat(TEST_EMAIL, {
      projectId: TEST_PROJECT,
      prompt: 'Start scene',
    });

    const ev2 = service.emitChatEvent(chatId, 'tool_call', { tool: 'generate_image' });
    const ev3 = service.emitChatEvent(chatId, 'media', {
      mediaId: 'img_1',
      url: 'https://lh3.googleusercontent.com/asb/img_1',
    });

    const received = [];
    const streamPromise = (async () => {
      for await (const frame of service.streamChat(chatId, ev2.id)) {
        received.push(frame);
      }
    })();

    setTimeout(() => {
      service.emitChatEvent(chatId, 'message', { role: 'assistant', text: 'Done!' });
      service.emitChatEvent(chatId, 'turn_end', { chatId });
    }, 20);

    await streamPromise;

    assert.equal(received.length, 3);
    assert.equal(received[0].id, ev3.id);
    assert.equal(received[0].event, 'media');
    assert.equal(received[1].event, 'message');
    assert.equal(received[2].event, 'turn_end');
  } finally {
    db.close();
  }
});

test('getChat supports long-polling wait: true and returns lastEventId', async () => {
  const { db, service } = createTestHarness();
  try {
    assert.equal(MAX_WAIT_MS, 50_000);

    const { chatId } = await service.createChat(TEST_EMAIL, {
      projectId: TEST_PROJECT,
      prompt: 'Wait for tool call',
    });

    const initial = await service.getChat(chatId);
    assert.equal(initial.lastEventId, 1);
    assert.equal(initial.turns.length, 1);

    setTimeout(() => {
      service.emitChatEvent(chatId, 'tool_call', { tool: 'generate_video' });
    }, 25);

    const polled = await service.getChat(chatId, {
      wait: true,
      waitMs: 5000,
      after: initial.lastEventId,
    });

    assert.equal(polled.toolCalls.length, 1);
    assert.equal(polled.toolCalls[0].data.tool, 'generate_video');
    assert.ok(polled.lastEventId > initial.lastEventId);
  } finally {
    db.close();
  }
});

test('answerApproval enforces 4-minute expiry (410 Gone) and handles approve/always/reject', async () => {
  const { db, service, advanceTime } = createTestHarness();
  try {
    const { chatId } = await service.createChat(TEST_EMAIL, {
      projectId: TEST_PROJECT,
      prompt: 'Render 4K video',
    });

    service.emitChatEvent(chatId, 'approval_required', {
      costCredits: 50,
      action: 'upscale_video',
    });

    // Advance past 4 minutes -> 410 Gone
    advanceTime(APPROVAL_EXPIRY_MS + 1000);

    await assert.rejects(
      () => service.answerApproval(chatId, 'approve'),
      (err) => {
        assert.ok(err instanceof FlowApiError);
        assert.equal(err.code, 'APPROVAL_EXPIRED');
        assert.equal(err.statusCode, HTTP_STATUS.GONE);
        return true;
      },
    );

    // Fresh approval within 4 minutes with 'always' updates chat & project approval mode
    await service.sendMessage(chatId, { prompt: 'Retry 4K video' });
    service.emitChatEvent(chatId, 'approval_required', {
      costCredits: 50,
      action: 'upscale_video',
    });
    advanceTime(60_000);

    const approved = await service.answerApproval(chatId, 'always');
    assert.equal(approved.answered, true);
    assert.equal(approved.decision, 'always');
    assert.equal(approved.status, 'running');

    const settings = await service.getSettings(TEST_EMAIL, TEST_PROJECT);
    assert.equal(settings.approval, 'auto');

    // Reject ends the turn cleanly
    service.emitChatEvent(chatId, 'approval_required', { costCredits: 100 });
    const rejected = await service.answerApproval(chatId, 'reject');
    assert.equal(rejected.decision, 'reject');
    assert.equal(rejected.status, 'idle');
  } finally {
    db.close();
  }
});

test('listChats, renameChat (<=200 chars), and deleteChat (keeps project media)', async () => {
  const { db, service } = createTestHarness();
  try {
    db.assets.upsert({
      media_id: 'asset_keep_1',
      email: TEST_EMAIL,
      project_id: TEST_PROJECT,
      media_type: 'image',
      remote_url: 'https://lh3.googleusercontent.com/asb/asset_keep_1',
    });

    const { chatId: chat1 } = await service.createChat(TEST_EMAIL, {
      projectId: TEST_PROJECT,
      title: 'First chat',
    });

    const chatPanel = {
      async listChats() {
        return [
          { chatId: 'web_chat_1', title: 'Started in Flow Web', updatedAt: Date.now() },
        ];
      },
    };

    const listed = await service.listChats(TEST_EMAIL, TEST_PROJECT, { chatPanel });
    assert.ok(listed.some((c) => c.chatId === chat1));
    assert.ok(listed.some((c) => c.chatId === 'web_chat_1'));

    const renamed = await service.renameChat(chat1, 'Updated Title');
    assert.equal(renamed.title, 'Updated Title');

    await assert.rejects(
      () => service.renameChat(chat1, 'x'.repeat(201)),
      (err) => {
        assert.ok(err instanceof FlowApiError);
        assert.equal(err.code, 'VALIDATION_ERROR');
        assert.equal(err.statusCode, HTTP_STATUS.BAD_REQUEST);
        return true;
      },
    );

    const deleted = await service.deleteChat(chat1);
    assert.deepEqual(deleted, { chatId: chat1, deleted: true });
    assert.equal(db.chats.get(chat1), null);
    assert.equal(db.sseEvents.listAfter(chat1, 0).length, 0);

    // Project media remains intact
    const keptAsset = db.assets.get('asset_keep_1');
    assert.ok(keptAsset);
    assert.equal(keptAsset.media_id, 'asset_keep_1');
  } finally {
    db.close();
  }
});
