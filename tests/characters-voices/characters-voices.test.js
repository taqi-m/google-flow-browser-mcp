import test from 'node:test';
import assert from 'node:assert/strict';
import { FlowApiError, HTTP_STATUS } from '../../src/state/errors.js';
import {
  listCharacters,
  getCharacter,
  createCharacter,
  deleteCharacter,
  extractCharacterMentions,
  createCharactersService,
} from '../../src/services/characters.service.js';
import {
  SYSTEM_VOICE_PRESETS,
  listVoices,
  getVoice,
  createVoice,
  deleteVoice,
  extractVoiceMentions,
  createVoicesService,
} from '../../src/services/voices.service.js';

const TEST_EMAIL = 'user@example.com';

test('listCharacters returns fast index { ref, name, voiceRef } without signed URLs', async () => {
  const charactersPage = {
    async list() {
      return [
        {
          ref: 'character_1',
          name: 'Hero',
          voiceRef: 'Zephyr',
          previewUrls: ['https://lh3.googleusercontent.com/asb/signed-should-not-appear'],
          raw: { extra: true },
        },
        {
          ref: 'character_2',
          name: 'Villain',
          voiceRef: null,
        },
      ];
    },
  };

  const result = await listCharacters(TEST_EMAIL, { charactersPage });

  assert.deepEqual(result, [
    { ref: 'character_1', name: 'Hero', voiceRef: 'Zephyr' },
    { ref: 'character_2', name: 'Villain', voiceRef: null },
  ]);
  assert.equal('previewUrls' in result[0], false);
  assert.equal('raw' in result[0], false);
});

test('getCharacter resolves fresh signed previewUrls and attached voice audioUrl', async () => {
  let resolvedVoiceRef = null;
  const charactersPage = {
    async getPreviews(ref) {
      assert.equal(ref, 'character_1');
      return {
        ref: 'character_1',
        name: 'Hero',
        description: 'Lead protagonist',
        voiceRef: 'referenceAudio_7',
        previewUrls: [
          'https://lh3.googleusercontent.com/asb/preview-1?sig=fresh1',
          'https://lh3.googleusercontent.com/asb/preview-2?sig=fresh2',
        ],
        audioUrl: null,
      };
    },
  };

  const voicesPage = {
    async resolveAudioUrl(ref) {
      resolvedVoiceRef = ref;
      return {
        ref,
        source: 'custom',
        audioUrl: 'https://flow.google.com/asb/voice-7.wav?sig=fresh3',
      };
    },
  };

  const detail = await getCharacter(TEST_EMAIL, 'character_1', { charactersPage, voicesPage });

  assert.equal(resolvedVoiceRef, 'referenceAudio_7');
  assert.deepEqual(detail, {
    ref: 'character_1',
    name: 'Hero',
    description: 'Lead protagonist',
    voiceRef: 'referenceAudio_7',
    previewUrls: [
      'https://lh3.googleusercontent.com/asb/preview-1?sig=fresh1',
      'https://lh3.googleusercontent.com/asb/preview-2?sig=fresh2',
    ],
    audioUrl: 'https://flow.google.com/asb/voice-7.wav?sig=fresh3',
  });
});

test('createCharacter validates 1-2 image refs before opening browser UI', async () => {
  let browserOpened = false;
  const runWithProfile = async () => {
    browserOpened = true;
    throw new Error('Should not open browser on validation error');
  };

  await assert.rejects(
    () => createCharacter(TEST_EMAIL, { name: 'Hero', images: [] }, { runWithProfile }),
    (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === HTTP_STATUS.BAD_REQUEST,
  );
  assert.equal(browserOpened, false);

  await assert.rejects(
    () => createCharacter(
      TEST_EMAIL,
      { name: 'Hero', images: ['img_1', 'img_2', 'img_3'] },
      { runWithProfile },
    ),
    (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === HTTP_STATUS.BAD_REQUEST,
  );
  assert.equal(browserOpened, false);

  let createdPayload = null;
  const charactersPage = {
    async create(payload) {
      createdPayload = payload;
      return { ref: 'character_3', ...payload };
    },
  };

  const created = await createCharacter(
    TEST_EMAIL,
    { name: ' Hero ', images: ['asset_1', 'asset_2'], voiceRef: 'Zephyr', description: 'Calm' },
    { charactersPage },
  );

  assert.deepEqual(createdPayload, {
    name: 'Hero',
    images: ['asset_1', 'asset_2'],
    voiceRef: 'Zephyr',
    description: 'Calm',
  });
  assert.equal(created.ref, 'character_3');
});

test('deleteCharacter deletes character and leaves attached voice intact', async () => {
  let voiceDeleteCalled = false;
  const charactersPage = {
    async delete(ref) {
      return { ref, deleted: true };
    },
  };
  const voicesPage = {
    async delete() {
      voiceDeleteCalled = true;
      return { deleted: true };
    },
  };

  const result = await deleteCharacter(TEST_EMAIL, 'character_1', { charactersPage, voicesPage });

  assert.deepEqual(result, { ref: 'character_1', deleted: true });
  assert.equal(voiceDeleteCalled, false);
});

test('listVoices returns 30 system presets + custom voices and supports source filtering', async () => {
  assert.equal(SYSTEM_VOICE_PRESETS.length, 30);

  const allVoices = [
    ...SYSTEM_VOICE_PRESETS.map((preset) => ({
      ref: preset,
      name: preset,
      source: 'system',
      preset,
      audioUrl: `https://flow.google.com/asb/presets/${preset}.wav`,
    })),
    {
      ref: 'referenceAudio_1',
      name: 'Narrator',
      source: 'custom',
      preset: null,
      audioUrl: 'https://flow.google.com/asb/custom/1.wav?sig=abc',
    },
  ];

  const voicesPage = {
    async list({ source = 'all' } = {}) {
      if (source === 'system') {
        return allVoices.filter((v) => v.source === 'system');
      }
      if (source === 'custom') {
        return allVoices.filter((v) => v.source === 'custom');
      }
      return allVoices;
    },
  };

  const all = await listVoices(TEST_EMAIL, { source: 'all' }, { voicesPage });
  const systemOnly = await listVoices(TEST_EMAIL, { source: 'system' }, { voicesPage });
  const customOnly = await listVoices(TEST_EMAIL, { source: 'custom' }, { voicesPage });

  assert.equal(all.length, 31);
  assert.equal(systemOnly.length, 30);
  assert.equal(customOnly.length, 1);
  assert.equal(customOnly[0].ref, 'referenceAudio_1');

  await assert.rejects(
    () => listVoices(TEST_EMAIL, { source: 'invalid' }, { voicesPage }),
    (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
  );
});

test('getVoice resolves preset .wav or fresh signed custom audioUrl', async () => {
  const voicesPage = {
    async resolveAudioUrl(ref) {
      if (ref === 'Zephyr') {
        return {
          ref: 'Zephyr',
          source: 'system',
          audioUrl: 'https://flow.google.com/asb/presets/Zephyr.wav',
        };
      }
      return {
        ref,
        source: 'custom',
        audioUrl: 'https://flow.google.com/asb/custom/ref1.wav?sig=signed',
      };
    },
  };

  const preset = await getVoice(TEST_EMAIL, 'Zephyr', { voicesPage });
  assert.equal(preset.source, 'system');
  assert.match(preset.audioUrl, /\.wav$/);

  const custom = await getVoice(TEST_EMAIL, 'referenceAudio_1', { voicesPage });
  assert.equal(custom.source, 'custom');
  assert.match(custom.audioUrl, /sig=signed/);
});

test('createVoice validates preset against 30 system presets before opening browser UI', async () => {
  let browserOpened = false;
  const runWithProfile = async () => {
    browserOpened = true;
    throw new Error('Should not open browser on invalid preset');
  };

  await assert.rejects(
    () => createVoice(TEST_EMAIL, { name: 'Custom', preset: 'NonExistentPreset' }, { runWithProfile }),
    (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
  );
  assert.equal(browserOpened, false);

  let receivedInput = null;
  const voicesPage = {
    async create(input) {
      receivedInput = input;
      return { ref: 'referenceAudio_2', ...input, source: 'custom' };
    },
  };

  const created = await createVoice(
    TEST_EMAIL,
    { name: ' Warm Host ', preset: 'zephyr', instructions: 'Speak warmly' },
    { voicesPage },
  );

  assert.deepEqual(receivedInput, {
    name: 'Warm Host',
    preset: 'Zephyr',
    instructions: 'Speak warmly',
  });
  assert.deepEqual(created, {
    ref: 'referenceAudio_2',
    name: 'Warm Host',
    preset: 'Zephyr',
    instructions: 'Speak warmly',
    source: 'custom',
  });
});

test('deleteVoice rejects immutable system presets with 400 IMMUTABLE_PRESET before opening browser UI', async () => {
  let browserOpened = false;
  const runWithProfile = async () => {
    browserOpened = true;
    throw new Error('Browser UI must not open for immutable preset');
  };

  await assert.rejects(
    () => deleteVoice(TEST_EMAIL, 'Zephyr', { runWithProfile }),
    (err) => err instanceof FlowApiError && err.code === 'IMMUTABLE_PRESET' && err.statusCode === 400,
  );
  assert.equal(browserOpened, false);

  await assert.rejects(
    () => deleteVoice(TEST_EMAIL, 'sulafat', { runWithProfile }),
    (err) => err instanceof FlowApiError && err.code === 'IMMUTABLE_PRESET' && err.statusCode === 400,
  );
  assert.equal(browserOpened, false);

  let deletedRef = null;
  const voicesPage = {
    async delete(ref) {
      deletedRef = ref;
      return { ref, deleted: true };
    },
  };

  const deleted = await deleteVoice(TEST_EMAIL, 'referenceAudio_1', { voicesPage });
  assert.equal(deletedRef, 'referenceAudio_1');
  assert.deepEqual(deleted, { ref: 'referenceAudio_1', deleted: true });
});

test('mention helpers and service factories work cleanly', async () => {
  assert.deepEqual(
    extractCharacterMentions('Have @character_1 walk past @character_2 and @character_1 again'),
    ['character_1', 'character_2'],
  );
  assert.deepEqual(
    extractVoiceMentions('Speak with @referenceAudio_3 and @referenceAudio_4'),
    ['referenceAudio_3', 'referenceAudio_4'],
  );

  const charSvc = createCharactersService({
    charactersPage: {
      async list() {
        return [{ ref: 'character_9', name: 'Scout', voiceRef: null }];
      },
    },
  });
  const chars = await charSvc.listCharacters(TEST_EMAIL);
  assert.deepEqual(chars, [{ ref: 'character_9', name: 'Scout', voiceRef: null }]);

  const voiceSvc = createVoicesService({
    voicesPage: {
      async list() {
        return [{ ref: 'referenceAudio_9', name: 'Echo', source: 'custom', preset: null, audioUrl: null }];
      },
    },
  });
  const voices = await voiceSvc.listVoices(TEST_EMAIL, { source: 'custom' });
  assert.equal(voices.length, 1);
  assert.equal(voices[0].ref, 'referenceAudio_9');
});
