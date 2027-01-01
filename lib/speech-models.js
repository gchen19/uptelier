'use strict';

// What lib/speech.js can fetch: the engine and the models to choose from.
// Every file is pinned to a version, a size and a checksum.
//
// memory: what the process holds at most. wrong: the words it got wrong of
// every 100, over 200 recordings of people (read text, accents from eleven
// parts of the world, talk in meetings, noise from cafés, traffic and
// kitchens); docs/speech.md has the table. cost: how many times as long as the
// model of the check (PROBE) it takes; between one thread and four that ratio
// moves by up to a half.

const npm = (name, size, sha512) => ({ name, size, sha512, url: `https://registry.npmjs.org/${name}/-/${name}-2.0.4.tgz` });

// sherpa-onnx (Apache-2.0), with ONNX Runtime (MIT) in it.
const ENGINE = {
  version: '2.0.4',
  api: npm('sherpa-onnx-node', 15399, 'VAwp1vsgjFH7k9OyLiAldKujzEGW7fUqXxBLgYfxIA4nQoJL5sHbpuMA+xfT0bo6XIIlOMPQUMTHaVR96++BhA=='),
  platforms: {
    'win32-x64': npm('sherpa-onnx-win-x64', 9321134, 'Lf1A2KpglbuiGpGDZYmZmsCmo52VzpKJD/3UU2ZGbva1vx2SdrOy6regSTJEJ5+qLS+eyJTYZ6O78gwWNFPR3g=='),
    'win32-arm64': npm('sherpa-onnx-win-arm64', 8901508, 'kYLuNMj2Gl+smZhqwrxeVa1t+TyM4Q/flcQ05aAWgt9xZp82augzRZCOozrROZ+Ez/z4teI1d92KmNp5tB/lww=='),
    'darwin-arm64': npm('sherpa-onnx-darwin-arm64', 10822267, 's4NckU2HXB+cdWVELMnSGcTEzPUXB4lHGipESIuCWnUdsLWE68YmGuxczykgaWqci5uHFp2Szd19YRcjsSAv4Q=='),
    'darwin-x64': npm('sherpa-onnx-darwin-x64', 12045255, '5xy7EAeHETMxumpvH9XVNCu6ObK9SuSdqgYUoU73Ov3POAh7VM0axUGjPrfenRrdfkoomcs2jaTg48NvHama1Q=='),
    'linux-x64': npm('sherpa-onnx-linux-x64', 11957555, 'jN2ZD8zg7WNLJtE9+qBytyQ6okyppEEfnjOZYE2dRQL1fLlfCwpA94y2W1RoF99dI6KxYHanvWILIqs0jsRSBQ=='),
    'linux-arm64': npm('sherpa-onnx-linux-arm64', 14753238, 'iou2bxfwlEhQ+mx5D44dBL3RtpkZGdPmpFUrNEy2wORZRVJHZKSI4o+GyafWw/IkCpRF9eCGGZtFM0K1Nx6eMA=='),
  },
  // For the models that take names to listen for. Few: each one is a word the
  // model would rather hear than what was said.
  words: ['Uptelier', 'KiCad', 'Vivado', 'Quartus', 'Verilog', 'GitHub', 'Tailscale', 'tmux', 'Codex', 'TypeScript', 'JSON'],
};

// The other engine: FastFlowLM (MIT), for the models with `npu`. It runs them on
// an AMD XDNA 2 NPU, on Linux (lib/npu.js). Most of the package is for language
// models; only `take` is unpacked.
const NPU_ENGINE = {
  version: '1.0.18',
  package: {
    url: 'https://github.com/ROCm/FastFlowLM/releases/download/v1.0.18/fastflowlm_1.0.18_linux.tar.gz',
    size: 89492642, sha256: 'f6a43f6047a003065cf258d9aa8b6a2daedfdf941dfa1fe0e95ee33a5e5468c8',
  },
  take: ['flm', 'flm-real', 'lib', 'model_list.json', 'model_info.json', 'THIRD_PARTY_NOTICES.txt', 'xclbins/Parakeet-TDT-0.6B-v3-NPU2', 'xclbins/Whisper-V3-Turbo-NPU2'],
};
// Its models lie where it looks for them: models/<name>/ in the model's folder.
const npuFiles = (name, files) => files.map(([file, size, sha256]) => ({ name: `models/${name}/${file}`, path: file, size, sha256 }));

const V3 = 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8';
const V3_REV = '1b9656b62082e659d631466eedad15e7fa75b2e0';

// To see that a model works here once it is installed (4 seconds, 24 kHz).
const SAMPLE = {
  url: `https://huggingface.co/${V3}/resolve/${V3_REV}/test_wavs/en.wav`,
  size: 184608, sha256: '148b936b43ce7c546a866e64da059f0458aee2d65e617f16e9d94f06e8d99ed6', rate: 24000,
  says: ['country', 'ask'],
};

// For the check of how fast this computer is (Speech.check): the smallest model
// there is, not good enough to be offered (20.3 words wrong of 100). MIT, Moonshine AI.
const PROBE = {
  id: 'check', name: 'The check', memory: 0.5e9,
  repo: 'csukuangfj2/sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27', rev: 'd1e6c30921780b8508d04b492dfb3ce8a51605d4',
  files: [
    { name: 'encoder_model.ort', size: 13281600, sha256: '94e90a4654fc45cdfedb77c4c08e1739f48862998e58fada384b25118134f221' },
    { name: 'decoder_model_merged.ort', size: 30412256, sha256: 'cf524c4862d36e9e5ab032eddc73637efd822d70e868ac575cf1a46e1e4708a0' },
    { name: 'tokens.txt', size: 549350, sha256: '2870d843e14c1e187bf1913a521562a63b53933814bd7f2145120468f494a049' },
  ],
  config: { moonshine: { encoder: './encoder_model.ort', mergedDecoder: './decoder_model_merged.ort' }, tokens: './tokens.txt' },
};

const MODELS = [
  {
    // CC-BY-4.0, NVIDIA
    id: 'parakeet-v3', name: 'Parakeet v3', words: true,
    about: 'NVIDIA’s model. Hears technical words and the names you give it.',
    languages: 'English and 24 other European languages',
    memory: 1.5e9, wrong: 7.5, cost: 4.7,
    repo: V3, rev: V3_REV,
    files: [
      { name: 'encoder.int8.onnx', size: 653312901, sha256: '75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f' },
      { name: 'decoder.int8.onnx', size: 11845274, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5' },
      { name: 'joiner.int8.onnx', size: 6355277, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98' },
      { name: 'tokens.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
      { name: 'bpe.vocab', size: 117408, sha256: '41d5e71b3591642eff088151efd7acd4e750124cc0054c8ba9fa3245187a4804' },
    ],
    config: {
      transducer: { encoder: './encoder.int8.onnx', decoder: './decoder.int8.onnx', joiner: './joiner.int8.onnx' },
      tokens: './tokens.txt', modelType: 'nemo_transducer', modelingUnit: 'bpe', bpeVocab: './bpe.vocab',
    },
  },
  {
    // MIT, OpenAI
    id: 'whisper-turbo', name: 'Whisper Turbo',
    about: 'OpenAI’s model. For languages the others don’t know; takes twice as long.',
    languages: '99 languages',
    memory: 2.2e9, wrong: 10.1, cost: 18.5,
    repo: 'csukuangfj/sherpa-onnx-whisper-turbo', rev: '2ca6ff69fc878651b770880507669577ac41c2ff',
    files: [
      { name: 'turbo-encoder.int8.onnx', size: 674716297, sha256: 'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b' },
      { name: 'turbo-decoder.int8.onnx', size: 361080764, sha256: '20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547' },
      { name: 'turbo-tokens.txt', size: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    ],
    config: { whisper: { encoder: './turbo-encoder.int8.onnx', decoder: './turbo-decoder.int8.onnx', language: '', task: 'transcribe' }, tokens: './turbo-tokens.txt' },
  },
  {
    // CC-BY-4.0, NVIDIA. (It knows Spanish, German and French too, but has to be
    // told which one it hears.)
    id: 'canary-180m', name: 'Canary',
    about: 'Nearly as good, with half the memory and a third of the download.',
    languages: 'English',
    memory: 0.8e9, wrong: 8.7, cost: 8.9,
    repo: 'csukuangfj/sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8', rev: '9077164e0d3dd1d5353743e89ceaa1d3a770838c',
    files: [
      { name: 'encoder.int8.onnx', size: 132678643, sha256: '7a75b4e2a5857a6dcc0819503bbe3fad66943db4a3ccf21d3f27c633667d303f' },
      { name: 'decoder.int8.onnx', size: 74437848, sha256: 'e41a2ab9c0c2fe81a1e8ade5a45fb02a74bc4db7d1f91b89a54a25e2cf79cba2' },
      { name: 'tokens.txt', size: 53555, sha256: '2dae6fc7815f9640645e0c765522b278ee0cef49b482d91f6913e334628d3e77' },
    ],
    config: { canary: { encoder: './encoder.int8.onnx', decoder: './decoder.int8.onnx', srcLang: 'en', tgtLang: 'en', usePnc: 1 }, tokens: './tokens.txt' },
  },
  {
    // MIT (the English models), Moonshine AI
    id: 'moonshine-base', name: 'Moonshine Base',
    about: 'Small and quick, for a computer with little memory.',
    languages: 'English',
    memory: 0.6e9, wrong: 13.4, cost: 2.3,
    repo: 'csukuangfj2/sherpa-onnx-moonshine-base-en-quantized-2026-02-27', rev: '8f4d6c58c03d40bcea40043bb7120a878f2bbef6',
    files: [
      { name: 'encoder_model.ort', size: 31326816, sha256: '7c66495948d0d08ec1af454cd4b5514862ae6511e94712a60e6d83eaec8dc8cf' },
      { name: 'decoder_model_merged.ort', size: 109424400, sha256: 'd9d7b333af34bc552580576ddcf248a1c6c839e0d3b43b09afb9376ed009899d' },
      { name: 'tokens.txt', size: 549350, sha256: '2870d843e14c1e187bf1913a521562a63b53933814bd7f2145120468f494a049' },
    ],
    config: { moonshine: { encoder: './encoder_model.ort', mergedDecoder: './decoder_model_merged.ort' }, tokens: './tokens.txt' },
  },
  // On the NPU. Only shown where there is one. (No `cost`: the check measures the
  // processor. Last, so that of two that are as good the one that takes names is
  // recommended.)
  {
    // CC-BY-4.0, NVIDIA
    id: 'parakeet-v3-npu', name: 'Parakeet v3 on the NPU',
    about: 'The same model on this computer’s NPU: faster, and it leaves the processor to other work. Takes some seconds to load, and can’t be given names to listen for.',
    languages: 'English and 24 other European languages',
    memory: 2.8e9, wrong: 7.5, npu: 'parakeet-tdt-v3:0.6b',
    repo: 'FastFlowLM/Parakeet-TDT-0.6B-v3-NPU2', rev: '77208f6d44ce1f9bfa2462c52cfd6acaca773785',
    files: npuFiles('Parakeet-TDT-0.6B-v3-NPU2', [
      ['config.json', 1153, 'e747b85e1bdfd300c8b8ac63bac8dd5221f8fe9bc275b48d06c735fcd6971b6e'],
      ['model.safetensors', 1255024848, '1c2275c75dab54471db903801b4f4b7f725e86e2b1c2374aac1334868909e47a'],
      ['processor_config.json', 392, '8346a93a3b987fa1dec57a78f045cd0817d21786589a5a096b41a57a446fd1d7'],
      ['tokenizer.json', 1159960, 'bd321b096832a3f270bd3b2a88823957920f1a5c5ada71114a26ea729d0cbe91'],
    ]),
  },
  {
    // MIT, OpenAI
    id: 'whisper-turbo-npu', name: 'Whisper Turbo on the NPU',
    about: 'The same model on this computer’s NPU: about twice as fast. For languages the others don’t know.',
    languages: '99 languages',
    memory: 2.2e9, wrong: 10.1, npu: 'whisper-v3:turbo',
    repo: 'FastFlowLM/Whisper-V3-Turbo-NPU2', rev: '611f2e150c4d61fc52780c17cd2f1d2c1675fd74',
    files: npuFiles('Whisper-V3-Turbo-NPU2', [
      ['config.json', 1283, '54481b3c31d2fc953ed383ec5670109bb4cbcaf1892e73ba568cbd23583688aa'],
      ['model.q4nx', 650175128, '8fb97604bf5762ee26efa696cfc9eb70724110358c7b4ca628a7973bf8a16291'],
      ['tokenizer.json', 2710337, '297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd'],
      ['tokenizer_config.json', 282897, 'c5486679eb96d17356cc53c6c3533009cc151d0015075f2eef482dfe8484c863'],
    ]),
  },
];

module.exports = { ENGINE, NPU_ENGINE, MODELS, SAMPLE, PROBE };
