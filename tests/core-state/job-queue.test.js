import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initDb } from '../../src/state/db.js';
import { JobQueue } from '../../src/state/job-queue.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('core-state job-queue', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn();
    }
  });

  it('persists job immediately and runs jobs strictly FIFO per email', async () => {
    const store = initDb(':memory:', { config: false });
    cleanups.push(() => store.close());

    const queue = new JobQueue(store);
    const executionOrder = [];

    const r1 = queue.enqueue('user1@test.com', { endpoint: '/images' }, async () => {
      executionOrder.push('start-1');
      await delay(25);
      executionOrder.push('end-1');
      return { id: 1 };
    });
    const r2 = queue.enqueue('user1@test.com', { endpoint: '/images' }, async () => {
      executionOrder.push('start-2');
      await delay(10);
      executionOrder.push('end-2');
      return { id: 2 };
    });
    const r3 = queue.enqueue('user1@test.com', { endpoint: '/images' }, async () => {
      executionOrder.push('start-3');
      executionOrder.push('end-3');
      return { id: 3 };
    });

    assert.equal(r1.status, 'created');
    assert.equal(store.jobs.get(r1.jobid).status, 'created');
    assert.equal(store.jobs.get(r2.jobid).status, 'created');
    assert.equal(store.jobs.get(r3.jobid).status, 'created');

    await queue.waitForIdle('user1@test.com');

    assert.deepEqual(executionOrder, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    assert.equal(store.jobs.get(r3.jobid).status, 'completed');
  });

  it('runs distinct email profiles concurrently without blocking each other', async () => {
    const store = initDb(':memory:', { config: false });
    cleanups.push(() => store.close());

    const queue = new JobQueue(store);
    const events = [];

    let releaseEmailA;
    const gateA = new Promise((resolve) => {
      releaseEmailA = resolve;
    });

    queue.enqueue('a@test.com', { endpoint: '/videos' }, async () => {
      events.push('a-start');
      await gateA;
      events.push('a-end');
      return { ok: true };
    });

    queue.enqueue('b@test.com', { endpoint: '/images' }, async () => {
      events.push('b-start');
      events.push('b-end');
      return { ok: true };
    });

    await queue.waitForIdle('b@test.com');
    assert.deepEqual(events, ['a-start', 'b-start', 'b-end']);

    releaseEmailA();
    await queue.waitForIdle('a@test.com');
    assert.deepEqual(events, ['a-start', 'b-start', 'b-end', 'a-end']);
  });

  it('pauses for heal with healing_required status and resumes in-place', async () => {
    const store = initDb(':memory:', { config: false });
    cleanups.push(() => store.close());

    const queue = new JobQueue(store);
    let resumedValue = null;

    const { jobid } = queue.enqueue('heal@test.com', { endpoint: '/images' }, async ({ pauseForHeal }) => {
      const resolution = await pauseForHeal({
        heal_id: 'heal-42',
        control_key: 'composer.submit',
        aria_snapshot: '- button "Generate"',
      });
      resumedValue = resolution;
      return { healed: true, selector: resolution.candidate };
    });

    // Wait briefly for worker to reach pauseForHeal
    await delay(20);
    assert.equal(store.jobs.get(jobid).status, 'healing_required');
    assert.equal(store.heals.get('heal-42').status, 'pending');

    queue.resumeHeal('heal-42', { candidate: { role: 'button', name: 'Generate' } });
    await queue.waitForIdle('heal@test.com');

    assert.deepEqual(resumedValue, { candidate: { role: 'button', name: 'Generate' } });
    assert.equal(store.heals.get('heal-42').status, 'resolved');
    assert.equal(store.jobs.get(jobid).status, 'completed');
  });

  it('delivers replyUrl webhook POST with 1 retry on failure', async () => {
    const store = initDb(':memory:', { config: false });
    cleanups.push(() => store.close());

    let attempts = 0;
    const received = [];

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(500);
          res.end('temporary error');
          return;
        }
        received.push(JSON.parse(body));
        res.writeHead(200);
        res.end('ok');
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => server.close());
    const { port } = server.address();

    const queue = new JobQueue(store, { webhookTimeoutMs: 5000 });
    const { jobid } = queue.enqueue(
      'hook@test.com',
      {
        endpoint: '/v1/google-flow/images',
        replyUrl: `http://127.0.0.1:${port}/webhook`,
      },
      async () => ({ mediaId: 'img-99' }),
    );

    await queue.waitForIdle();

    assert.equal(attempts, 2);
    assert.equal(received.length, 1);
    assert.equal(received[0].jobid, jobid);
    assert.equal(received[0].status, 'completed');
    assert.deepEqual(received[0].response, { mediaId: 'img-99' });
  });
});
