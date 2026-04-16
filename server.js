const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// Load .env file
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf-8').split('\n').forEach(line => {
    const match = line.match(/^\s*([\w]+)\s*=\s*(.+?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  });
}

const app = express();
const PORT = Number(process.env.PORT) || 42617;
const TAG_C_CONF_THRESHOLD = 0.90;
const TAG_C_SCENE_RELATION_THRESHOLD = 0.80;
const TAG_C_PIPELINE_VERSION = '2026-04-16-primary-type-v6-summary-context';
const PRIMARY_TYPE_DECISION_MODEL = 'qwen-plus';
const PRIMARY_TYPE_REASON_MAX_CHARS = 240;
const GETI_V2_STYLE_MAX_CHARS = 1000;
const LOGS_DIR = path.join(__dirname, 'logs');
const REQUEST_LOGS_DIR = path.join(LOGS_DIR, 'requests');
const ANALYSIS_RESULTS_DIR = path.join(LOGS_DIR, 'analysis-results');
const TASK_CACHE_DIR = path.join(LOGS_DIR, 'task-cache');
const ANALYZE_ASR_MODE = ['sync', 'auto', 'filetrans'].includes(String(process.env.ANALYZE_ASR_MODE || 'sync').trim().toLowerCase())
  ? String(process.env.ANALYZE_ASR_MODE || 'sync').trim().toLowerCase()
  : 'sync';

function ensureDirSync(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function currentDateStamp() {
  return new Date().toISOString().slice(0, 10);
}

function appendJsonLine(filePath, payload) {
  fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`, 'utf-8');
}

function writeRequestLog(scope, requestId, payload) {
  try {
    ensureDirSync(LOGS_DIR);
    ensureDirSync(REQUEST_LOGS_DIR);
    appendJsonLine(path.join(LOGS_DIR, `${scope}-${currentDateStamp()}.jsonl`), payload);
    appendJsonLine(path.join(REQUEST_LOGS_DIR, `${scope}-${requestId}.jsonl`), payload);
  } catch (error) {
    console.error(JSON.stringify({
      ts: nowIso(),
      level: 'error',
      scope: 'logger',
      event: 'request_log_write_failed',
      requestId,
      message: error?.message || String(error)
    }));
  }
}

function getAnalysisResultPath(requestId) {
  return path.join(ANALYSIS_RESULTS_DIR, `${requestId}.json`);
}

function writeAnalysisResult(requestId, payload) {
  ensureDirSync(LOGS_DIR);
  ensureDirSync(ANALYSIS_RESULTS_DIR);
  fs.writeFileSync(getAnalysisResultPath(requestId), JSON.stringify(payload, null, 2), 'utf-8');
}

function readAnalysisResult(requestId) {
  const filePath = getAnalysisResultPath(requestId);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function createSha1(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

function getTaskCachePath(cacheKey) {
  return path.join(TASK_CACHE_DIR, `${cacheKey}.json`);
}

function readTaskCache(cacheKey) {
  const filePath = getTaskCachePath(cacheKey);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function writeTaskCache(cacheKey, payload) {
  ensureDirSync(LOGS_DIR);
  ensureDirSync(TASK_CACHE_DIR);
  fs.writeFileSync(getTaskCachePath(cacheKey), JSON.stringify(payload, null, 2), 'utf-8');
}

function createCachedTaskStore({ cacheKey, audioHash, promptHash, promptText, normalPrompt, filename, sizeBytes, mimeType, audioFormat }) {
  return {
    cacheKey,
    audioHash,
    promptHash,
    promptText: promptText || '',
    normalPrompt: normalPrompt || DEFAULT_OMNI_PROMPT,
    filename: filename || '',
    sizeBytes: sizeBytes || 0,
    mimeType: mimeType || '',
    audioFormat: audioFormat || '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    asr: null,
    models: {}
  };
}

function normalizeCacheKeyList(...values) {
  const seen = new Set();
  const result = [];
  values.flat(Infinity).forEach(value => {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    result.push(normalized);
  });
  return result;
}

function getLibraryCacheMetadata(item = {}) {
  const cacheKeys = normalizeCacheKeyList(item.cacheKeys, item.cacheKey);
  return {
    cacheKey: String(item.cacheKey || cacheKeys[cacheKeys.length - 1] || '').trim(),
    cacheKeys,
    audioHash: String(item.audioHash || '').trim(),
    promptHash: String(item.promptHash || '').trim()
  };
}

function cacheBucketMatchesLibraryItem(bucket, item = {}) {
  if (!bucket || typeof bucket !== 'object') return false;

  const targetRawText = String(item.audioDescription || '').trim();
  if (targetRawText && String(bucket.raw?.text || '').trim() === targetRawText) return true;

  const targetStructuredTags = String(item.structuredTagsV3 || item.structuredTags || '').trim();
  if (targetStructuredTags && String(bucket.outputs?.tag?.structuredTagsV3 || '').trim() === targetStructuredTags) return true;

  const targetLyricDraft = String(item.lyricStructuredDraft || '').trim();
  if (targetLyricDraft && String(bucket.outputs?.lyric?.lyricStructuredDraft || '').trim() === targetLyricDraft) return true;

  return false;
}

function taskCacheMatchesLibraryItem(cache, item = {}) {
  if (!cache || typeof cache !== 'object') return false;

  const cacheMeta = getLibraryCacheMetadata(item);
  if (cacheMeta.cacheKeys.includes(String(cache.cacheKey || '').trim())) return true;
  if (cacheMeta.audioHash && String(cache.audioHash || '').trim() === cacheMeta.audioHash) return true;
  if (item.filename && String(cache.filename || '').trim() === String(item.filename || '').trim()) return true;

  const targetAsr = String(item.asrTranscript || '').trim();
  if (targetAsr && String(cache.asr?.text || '').trim() === targetAsr) return true;

  return Object.values(cache.models || {}).some(bucket => cacheBucketMatchesLibraryItem(bucket, item));
}

function findTaskCacheKeysForLibraryItem(item = {}) {
  const matchedKeys = new Set(getLibraryCacheMetadata(item).cacheKeys);
  if (!fs.existsSync(TASK_CACHE_DIR)) return [...matchedKeys];

  fs.readdirSync(TASK_CACHE_DIR)
    .filter(filename => filename.endsWith('.json'))
    .forEach(filename => {
      const filePath = path.join(TASK_CACHE_DIR, filename);
      try {
        const cache = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (!taskCacheMatchesLibraryItem(cache, item)) return;
        matchedKeys.add(String(cache.cacheKey || filename.replace(/\.json$/i, '')).trim());
      } catch (error) {
        console.error('Failed to inspect task cache file:', filePath, error.message);
      }
    });

  return [...matchedKeys].filter(Boolean);
}

function deleteTaskCacheEntries(cacheKeys = []) {
  const removedKeys = [];
  const errors = [];

  normalizeCacheKeyList(cacheKeys).forEach(cacheKey => {
    const filePath = getTaskCachePath(cacheKey);
    if (!fs.existsSync(filePath)) return;
    try {
      fs.unlinkSync(filePath);
      removedKeys.push(cacheKey);
    } catch (error) {
      errors.push({
        cacheKey,
        message: error?.message || String(error)
      });
    }
  });

  return {
    removedKeys,
    removedCount: removedKeys.length,
    errors
  };
}

function ensureCachedModelBucket(cache, model) {
  if (!cache.models || typeof cache.models !== 'object') {
    cache.models = {};
  }
  if (!cache.models[model]) {
    cache.models[model] = {
      raw: null,
      outputs: {
        tag: null,
        lyric: null,
        geti: null,
        geti_v2: null
      }
    };
  }
  if (!cache.models[model].outputs || typeof cache.models[model].outputs !== 'object') {
    cache.models[model].outputs = {
      tag: null,
      lyric: null,
      geti: null,
      geti_v2: null
    };
  }
  return cache.models[model];
}

function emptyGetiPromptV2() {
  return {
    compactEn: '',
    compactZh: '',
    styleDetailedZh: '',
    styleDetailedEn: '',
    excludeEn: '',
    controlMeta: {
      genre: [],
      moodEnergy: [],
      vocals: [],
      instruments: [],
      texture: [],
      grooveTempo: [],
      structure: []
    }
  };
}

function normalizeStringArray(items) {
  return Array.isArray(items)
    ? items.map(item => String(item || '').trim()).filter(Boolean)
    : [];
}

function normalizeSingleLineText(value, maxChars = Infinity) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  if (!Number.isFinite(maxChars) || normalized.length <= maxChars) {
    return normalized;
  }
  const clipped = normalized.slice(0, maxChars).trim();
  const lastSpace = clipped.lastIndexOf(' ');
  if (lastSpace >= maxChars - 40) {
    return clipped.slice(0, lastSpace).trim();
  }
  return clipped;
}

function normalizeGetiPromptV2(prompt) {
  const controlMeta = prompt?.controlMeta || {};
  return {
    compactEn: normalizeSingleLineText(prompt?.compactEn || ''),
    compactZh: normalizeSingleLineText(prompt?.compactZh || ''),
    styleDetailedZh: normalizeSingleLineText(prompt?.styleDetailedZh || ''),
    styleDetailedEn: normalizeSingleLineText(prompt?.styleDetailedEn || '', GETI_V2_STYLE_MAX_CHARS),
    excludeEn: normalizeSingleLineText(prompt?.excludeEn || ''),
    controlMeta: {
      genre: normalizeStringArray(controlMeta.genre),
      moodEnergy: normalizeStringArray(controlMeta.moodEnergy),
      vocals: normalizeStringArray(controlMeta.vocals),
      instruments: normalizeStringArray(controlMeta.instruments),
      texture: normalizeStringArray(controlMeta.texture),
      grooveTempo: normalizeStringArray(controlMeta.grooveTempo),
      structure: normalizeStringArray(controlMeta.structure)
    }
  };
}

function normalizeMultilineText(value, maxChars = Infinity) {
  const normalized = String(value || '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!Number.isFinite(maxChars) || normalized.length <= maxChars) {
    return normalized;
  }
  const clipped = normalized.slice(0, maxChars).trim();
  const lastBreak = Math.max(clipped.lastIndexOf('\n\n'), clipped.lastIndexOf('\n'));
  if (lastBreak >= maxChars - 120) {
    return clipped.slice(0, lastBreak).trim();
  }
  return clipped;
}

function parseJsonObjectSafe(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch (error) {
    return null;
  }
}

function normalizePrimaryType(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return 'unknown';
  if (['歌曲', 'song', 'track'].includes(normalized)) return '歌曲';
  if (['配乐', 'soundtrack', 'score', 'underscore'].includes(normalized)) return '配乐';
  return 'unknown';
}

function normalizePrimaryTypeDecision(decision = null) {
  if (!decision || typeof decision !== 'object') return null;
  const primaryType = normalizePrimaryType(decision.primaryType || decision.type);
  if (primaryType === 'unknown') return null;

  const confidence = Number(decision.confidence ?? decision.conf ?? 0);
  return {
    primaryType,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    reason: normalizeMultilineText(decision.reason || decision.rationale || '', PRIMARY_TYPE_REASON_MAX_CHARS),
    evidence: normalizeStringArray(decision.evidence || decision.evidenceTags || decision.signals || []).slice(0, 8),
    source: String(decision.source || '').trim(),
    version: String(decision.version || '').trim()
  };
}

function hasLikelyLyrics(asrTranscript = '') {
  const normalized = String(asrTranscript || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\s`~!@#$%^&*()_\-+=[\]{};:'"\\|,.<>/?，。！？；：（）【】、《》“”‘’]/g, '');
  return normalized.length >= 10;
}

function shouldPromoteSongFromAsr(asrTranscript = '', primaryTypeDecision = null) {
  if (!hasLikelyLyrics(asrTranscript)) return false;
  const normalizedDecision = normalizePrimaryTypeDecision(primaryTypeDecision);
  return normalizedDecision?.primaryType !== '歌曲';
}

const PRIMARY_TYPE_SCENE_RULES = Object.freeze([
  { tag: '影视/纪录片', pattern: /影视|电影|电视剧|剧集|纪录片|预告片|trailer|film|movie|documentary|series/i },
  { tag: '游戏场景', pattern: /游戏|主界面|菜单|战斗|探索|boss|battle|exploration|menu|title screen|game/i },
  { tag: '配乐/主题', pattern: /配乐|背景音乐|片头|片尾|主题|主题音乐|主旋律|main title|theme|score|soundtrack|underscore|cue/i },
  { tag: '功能场景', pattern: /广告|品牌宣传|短视频|vlog|播客|旁白|冥想|疗愈|放松|meditation|healing|voiceover|podcast|vlog|commercial|brand/i },
  { tag: '电影感', pattern: /cinematic|史诗配乐|氛围铺底|叙事感|场景感/i }
]);

const PRIMARY_TYPE_SONG_RULES = Object.freeze([
  { tag: '舞曲/舞池', pattern: /舞池|舞曲|club|dance floor|dance-oriented|dance track/i },
  { tag: '单曲/专辑', pattern: /单曲|专辑|album|single|radio|chart/i },
  { tag: '歌手/乐队', pattern: /歌手|乐队|band|singer|vocalist|rapper/i },
  { tag: '歌曲表达', pattern: /歌曲|情歌|ballad|anthem|love song|pop song|rock song|rap song/i },
  { tag: '流派作品', pattern: /salsa|mambo|cha-?cha|city pop|house|techno|trance|disco|funk/i }
]);

function collectPrimaryTypeHeuristicHits(text = '', rules = []) {
  const source = String(text || '');
  return rules
    .filter(rule => rule.pattern.test(source))
    .map(rule => rule.tag);
}

function inferPrimaryTypeHeuristically(audioDescription = '', asrTranscript = '') {
  const mergedText = [audioDescription, asrTranscript].filter(Boolean).join('\n');
  const sceneHits = collectPrimaryTypeHeuristicHits(mergedText, PRIMARY_TYPE_SCENE_RULES);
  const songHits = collectPrimaryTypeHeuristicHits(mergedText, PRIMARY_TYPE_SONG_RULES);
  const lyricSignal = hasLikelyLyrics(asrTranscript);
  const instrumentalSignal = /纯器乐|无歌词|instrumental|no vocals|no lyrics/i.test(mergedText);

  if (lyricSignal) {
    return {
      primaryType: '歌曲',
      confidence: 0.96,
      reason: 'ASR 已识别出稳定歌词文本，一级分类优先按歌曲处理。',
      evidence: normalizeStringArray(['ASR稳定歌词', ...songHits]).slice(0, 8),
      source: 'heuristic',
      version: TAG_C_PIPELINE_VERSION
    };
  }

  if (!lyricSignal && sceneHits.length >= 2 && sceneHits.length >= songHits.length + 1) {
    return {
      primaryType: '配乐',
      confidence: 0.92,
      reason: `本地规则识别到较强的功能/场景导向信号（${sceneHits.join('、')}），且没有稳定歌词信号，优先按配乐处理。`,
      evidence: sceneHits,
      source: 'heuristic',
      version: TAG_C_PIPELINE_VERSION
    };
  }

  if (instrumentalSignal && sceneHits.length >= 1 && sceneHits.length >= songHits.length) {
    return {
      primaryType: '配乐',
      confidence: 0.88,
      reason: `描述里出现纯器乐/无歌词信号，并且存在功能场景线索（${sceneHits.join('、')}），因此向配乐侧纠偏。`,
      evidence: sceneHits,
      source: 'heuristic',
      version: TAG_C_PIPELINE_VERSION
    };
  }

  return null;
}

function mergePrimaryTypeDecision(modelDecision, heuristicDecision) {
  const normalizedModelDecision = normalizePrimaryTypeDecision(modelDecision);
  const normalizedHeuristicDecision = normalizePrimaryTypeDecision(heuristicDecision);

  if (!normalizedModelDecision) return normalizedHeuristicDecision;
  if (!normalizedHeuristicDecision) {
    return {
      ...normalizedModelDecision,
      version: normalizedModelDecision.version || TAG_C_PIPELINE_VERSION
    };
  }

  if (normalizedModelDecision.primaryType === normalizedHeuristicDecision.primaryType) {
    return {
      ...normalizedModelDecision,
      confidence: Math.max(normalizedModelDecision.confidence, normalizedHeuristicDecision.confidence),
      reason: normalizedModelDecision.reason || normalizedHeuristicDecision.reason,
      evidence: normalizeStringArray([
        ...normalizedModelDecision.evidence,
        ...normalizedHeuristicDecision.evidence
      ]).slice(0, 8),
      source: 'model+heuristic',
      version: TAG_C_PIPELINE_VERSION
    };
  }

  if (normalizedHeuristicDecision.confidence >= 0.88 && normalizedHeuristicDecision.confidence > normalizedModelDecision.confidence) {
    return {
      ...normalizedHeuristicDecision,
      reason: `${normalizedHeuristicDecision.reason} 模型初判为${normalizedModelDecision.primaryType}${normalizedModelDecision.reason ? `，原始理由：${normalizedModelDecision.reason}` : ''}`,
      evidence: normalizeStringArray([
        ...normalizedHeuristicDecision.evidence,
        ...normalizedModelDecision.evidence
      ]).slice(0, 8),
      source: 'heuristic_override',
      version: TAG_C_PIPELINE_VERSION
    };
  }

  return {
    ...normalizedModelDecision,
    version: TAG_C_PIPELINE_VERSION
  };
}

function extractTagLabels(items, maxItems = 6) {
  if (!Array.isArray(items)) return [];
  return items
    .map(item => {
      if (!item) return '';
      if (typeof item === 'string') return item.trim();
      return String(item.tag || '').trim();
    })
    .filter(Boolean)
    .slice(0, maxItems);
}

function summarizeStructuredTagsV3ForGetiV2(structuredTagsV3, readableVersionV3 = '') {
  const parsed = parseJsonObjectSafe(structuredTagsV3);
  if (!parsed || typeof parsed !== 'object') {
    return normalizeMultilineText(readableVersionV3 || '', 1200);
  }

  const level1 = parsed['一级分类'] || {};
  const level2 = parsed['二级分类'] || {};
  const level3 = parsed['三级分类'] || {};
  const tags = parsed['标签'] || {};
  const musicParams = tags['音乐参数'] || {};

  const summaryLines = [];
  const level1Type = String(level1['类型'] || '').trim();
  const hasVocals = typeof level1['有人声'] === 'boolean'
    ? (level1['有人声'] ? '是' : '否')
    : '';
  if (level1Type) {
    summaryLines.push(`- 一级分类: ${level1Type}${hasVocals ? `（有人声: ${hasVocals}）` : ''}`);
  }

  const level2Tags = extractTagLabels(level2['标签'], 4);
  if (level2Tags.length) {
    const dimension = String(level2['分类维度'] || '').trim();
    summaryLines.push(`- 二级分类${dimension ? `（${dimension}）` : ''}: ${level2Tags.join(' / ')}`);
  }

  const level3Tags = extractTagLabels(level3['标签'], 4);
  if (level3Tags.length) {
    summaryLines.push(`- 三级分类: ${level3Tags.join(' / ')}`);
  }

  const moodTags = extractTagLabels(tags['情绪'], 6);
  if (moodTags.length) {
    summaryLines.push(`- 情绪: ${moodTags.join(' / ')}`);
  }

  const instrumentTags = extractTagLabels(musicParams['乐器'], 8);
  if (instrumentTags.length) {
    summaryLines.push(`- 乐器: ${instrumentTags.join(' / ')}`);
  }

  const vocalStyle = String(musicParams['人声']?.['唱法'] || '').trim();
  if (vocalStyle && vocalStyle !== 'unknown') {
    summaryLines.push(`- 人声: ${vocalStyle}`);
  }

  const languageTag = String(musicParams['语言']?.['tag'] || '').trim();
  if (languageTag && languageTag !== 'unknown') {
    summaryLines.push(`- 语言: ${languageTag}`);
  }

  const energy = String(musicParams['能量']?.['值'] || '').trim();
  if (energy && energy !== 'unknown') {
    summaryLines.push(`- 能量: ${energy}`);
  }

  const textureTags = extractTagLabels(musicParams['质感'], 6);
  if (textureTags.length) {
    summaryLines.push(`- 质感: ${textureTags.join(' / ')}`);
  }

  const bpmValue = String(musicParams['BPM']?.['值'] || '').trim();
  if (bpmValue && bpmValue !== 'unknown') {
    summaryLines.push(`- BPM: ${bpmValue}`);
  }

  const timeSignature = String(musicParams['拍号']?.['值'] || '').trim();
  if (timeSignature && timeSignature !== 'unknown') {
    summaryLines.push(`- 拍号: ${timeSignature}`);
  }

  const keyValue = String(musicParams['调号']?.['值'] || '').trim();
  const scaleValue = String(musicParams['大小调']?.['值'] || '').trim();
  if ((keyValue && keyValue !== 'unknown') || (scaleValue && scaleValue !== 'unknown')) {
    summaryLines.push(`- 调性: ${[keyValue, scaleValue].filter(Boolean).join(' / ')}`);
  }

  return summaryLines.join('\n');
}

function summarizeLyricStructureForGetiV2(lyricStructureJson) {
  const sections = Array.isArray(lyricStructureJson?.sections) ? lyricStructureJson.sections : [];
  if (!sections.length) return '';

  return sections
    .slice(0, 6)
    .map(section => {
      const type = String(section?.type || '').trim();
      const title = String(section?.title || '').trim();
      const mood = String(section?.meta?.mood || '').trim();
      const energy = String(section?.meta?.energy || '').trim();
      const instrument = String(section?.meta?.instrument || '').trim();
      const vocal = String(section?.meta?.vocal || '').trim();
      const direction = Array.isArray(section?.stageDirections) ? String(section.stageDirections[0] || '').trim() : '';
      const label = [title, type].filter(Boolean).join(' / ') || 'section';
      const details = [
        mood ? `mood=${mood}` : '',
        energy ? `energy=${energy}` : '',
        instrument ? `instrument=${instrument}` : '',
        vocal ? `vocal=${vocal}` : '',
        direction ? `direction=${direction}` : ''
      ].filter(Boolean);
      return `- ${label}: ${details.join('; ')}`;
    })
    .join('\n');
}

const GETI_V2_LANGUAGE_RULES = [
  {
    label: 'Taiwanese Hokkien',
    matchers: [/taiwanese hokkien/i, /\bhokkien\b/i, /\bminnan\b/i, /闽南语|閩南語|台语|台語/],
    requiredPattern: /taiwanese hokkien|hokkien|minnan/i,
    conflictPatterns: [/\bmandopop\b/i, /\bmandarin(?: chinese)? pop\b/i, /\bchinese pop\b/i]
  },
  {
    label: 'Cantonese',
    matchers: [/\bcantonese\b/i, /粤语|粵語/],
    requiredPattern: /cantonese/i,
    conflictPatterns: [/\bmandopop\b/i, /\bmandarin(?: chinese)? pop\b/i, /\bmandarin\b/i]
  },
  {
    label: 'Mandarin Chinese',
    matchers: [/\bmandarin\b/i, /国语|國語|普通话|普通話/],
    requiredPattern: /mandarin/i,
    conflictPatterns: []
  },
  {
    label: 'Japanese',
    matchers: [/\bjapanese\b/i, /日语|日語|日文/],
    requiredPattern: /japanese/i,
    conflictPatterns: []
  },
  {
    label: 'Korean',
    matchers: [/\bkorean\b/i, /韩语|韓語/],
    requiredPattern: /korean/i,
    conflictPatterns: []
  },
  {
    label: 'English',
    matchers: [/\benglish\b/i, /英文|英语|英語/],
    requiredPattern: /english/i,
    conflictPatterns: []
  },
  {
    label: 'Instrumental / wordless',
    matchers: [/\binstrumental\b/i, /\bwordless\b/i, /无歌词|無歌詞|纯音乐|純音樂|无词|無詞/],
    requiredPattern: /instrumental|wordless/i,
    conflictPatterns: []
  }
];

function detectGetiV2HardAnchors({
  audioDescription = '',
  asrTranscript = '',
  structuredTagsSummary = '',
  lyricStructureSummary = '',
  bpm = null,
  key = '',
  scale = ''
}) {
  const evidenceText = [
    audioDescription,
    asrTranscript,
    structuredTagsSummary,
    lyricStructureSummary
  ].filter(Boolean).join('\n');

  const languages = [];
  GETI_V2_LANGUAGE_RULES.forEach(rule => {
    if (rule.matchers.some(pattern => pattern.test(evidenceText))) {
      languages.push(rule);
    }
  });

  const vocalAnchors = [];
  if (/\bfemale vocals?\b|\bfemale lead\b|女声|女聲|女主唱/.test(evidenceText)) {
    vocalAnchors.push({
      label: 'female vocals',
      requiredPattern: /female vocals?|female lead/i,
      conflictPatterns: [/\bmale vocals?\b|\bmale lead\b/i]
    });
  }
  if (/\bmale vocals?\b|\bmale lead\b|男声|男聲|男主唱/.test(evidenceText)) {
    vocalAnchors.push({
      label: 'male vocals',
      requiredPattern: /male vocals?|male lead/i,
      conflictPatterns: [/\bfemale vocals?\b|\bfemale lead\b/i]
    });
  }

  const explicitBpm = String(bpm || '').trim();
  const scaleLabel = String(scale || '').trim();
  const keyLabel = String(key || '').trim();
  const summaryLines = [];
  if (languages.length) {
    summaryLines.push(`- 语言/方言: ${languages.map(item => item.label).join(' / ')}`);
  }
  if (vocalAnchors.length) {
    summaryLines.push(`- 人声锚点: ${vocalAnchors.map(item => item.label).join(' / ')}`);
  }
  if (explicitBpm) {
    summaryLines.push(`- 节奏线索: ${explicitBpm} BPM`);
  }
  if (keyLabel || scaleLabel) {
    summaryLines.push(`- 调性线索: ${[keyLabel, scaleLabel].filter(Boolean).join(' / ')}`);
  }

  const structureEvidenceText = `${audioDescription}\n${lyricStructureSummary}`;
  const allowedStructureTerms = {
    bridge: /\bbridge\b|桥段|橋段/.test(structureEvidenceText),
    breakdown: /\bbreakdown\b|breakdown 段|breakdown段/.test(structureEvidenceText),
    drop: /\bdrop\b|drop 段|drop段/.test(structureEvidenceText)
  };
  const blockedTerms = Object.entries(allowedStructureTerms)
    .filter(([, allowed]) => !allowed)
    .map(([term]) => term);
  if (blockedTerms.length) {
    summaryLines.push(`- 无明确证据的结构词: ${blockedTerms.join(' / ')}`);
  }

  return {
    languages,
    vocalAnchors,
    allowedStructureTerms,
    summaryLines
  };
}

function buildGetiV2PromptContext({
  sourceModel = '',
  audioDescription = '',
  asrTranscript = '',
  structuredTagsV3 = '',
  readableVersionV3 = '',
  lyricStructureJson = null,
  bpm = null,
  key = '',
  scale = ''
}) {
  const structuredTagsSummary = summarizeStructuredTagsV3ForGetiV2(structuredTagsV3, readableVersionV3);
  const lyricStructureSummary = summarizeLyricStructureForGetiV2(lyricStructureJson);
  const hardAnchors = detectGetiV2HardAnchors({
    audioDescription,
    asrTranscript,
    structuredTagsSummary,
    lyricStructureSummary,
    bpm,
    key,
    scale
  });

  const tempoAndKeyHints = [];
  if (bpm) tempoAndKeyHints.push(`- 前端 BPM: ${bpm}`);
  if (key || scale) tempoAndKeyHints.push(`- 前端调性: ${[key, scale].filter(Boolean).join(' / ')}`);

  const evidenceBlocks = [
    `【来源模型】\n${sourceModel || 'unknown'}`,
    `【证据 1：原始音频理解】\n${normalizeMultilineText(audioDescription || '', 3600) || '（无）'}`,
    `【证据 2：ASR / 人声线索】\n${normalizeMultilineText(asrTranscript || '', 1200) || '（当前没有可靠 ASR）'}`,
    `【证据 3：标签C摘要】\n${structuredTagsSummary || '（当前没有标签C摘要）'}`,
    `【证据 4：段落 / 结构线索】\n${lyricStructureSummary || '（当前没有额外结构摘要）'}`,
    `【证据 5：节奏 / 调性线索】\n${tempoAndKeyHints.join('\n') || '（当前没有前端节奏或调性线索）'}`
  ];

  return {
    hardAnchors,
    promptInput: evidenceBlocks.join('\n\n'),
    anchorSummaryText: hardAnchors.summaryLines.length
      ? hardAnchors.summaryLines.join('\n')
      : '- 当前没有抽取到需要强制保留的本地硬锚点'
  };
}

function validateGetiV2Output(prompt, hardAnchors) {
  const normalized = normalizeGetiPromptV2(prompt || {});
  const styleDetailedEn = normalized.styleDetailedEn || '';
  const errors = [];

  hardAnchors.languages.forEach(language => {
    if (language.requiredPattern && !language.requiredPattern.test(styleDetailedEn)) {
      errors.push(`style_detailed_en 必须明确保留语言/方言锚点：${language.label}`);
    }
    (language.conflictPatterns || []).forEach(pattern => {
      if (pattern.test(styleDetailedEn)) {
        errors.push(`style_detailed_en 出现了与 ${language.label} 冲突的宽泛语言/流派词`);
      }
    });
  });

  hardAnchors.vocalAnchors.forEach(vocal => {
    if (vocal.requiredPattern && !vocal.requiredPattern.test(styleDetailedEn)) {
      errors.push(`style_detailed_en 必须明确保留人声锚点：${vocal.label}`);
    }
    (vocal.conflictPatterns || []).forEach(pattern => {
      if (pattern.test(styleDetailedEn)) {
        errors.push(`style_detailed_en 出现了与 ${vocal.label} 冲突的人声描述`);
      }
    });
  });

  if (!hardAnchors.allowedStructureTerms.bridge && /\bbridge\b/i.test(styleDetailedEn)) {
    errors.push('style_detailed_en 不应凭空写 bridge');
  }
  if (!hardAnchors.allowedStructureTerms.breakdown && /\bbreakdown\b/i.test(styleDetailedEn)) {
    errors.push('style_detailed_en 不应凭空写 breakdown');
  }
  if (!hardAnchors.allowedStructureTerms.drop && /\bdrop\b/i.test(styleDetailedEn)) {
    errors.push('style_detailed_en 不应凭空写 drop');
  }

  return {
    ok: errors.length === 0,
    errors
  };
}

// --- Library storage helpers ---
const LIBRARY_PATH = path.join(__dirname, 'data', 'library.json');

function readLibrary() {
  if (!fs.existsSync(LIBRARY_PATH)) return { version: 1, items: [] };
  const raw = fs.readFileSync(LIBRARY_PATH, 'utf-8');
  const parsed = JSON.parse(raw);
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const normalizedItems = items.map(item => {
    const normalizedTagPayload = normalizeStructuredTagPayloadV3(item?.structuredTagsV3 || '', item?.readableVersionV3 || '');
    const cacheMeta = getLibraryCacheMetadata(item);
    return {
      ...item,
      getiPrompt: {
        zh: item?.getiPrompt?.zh || '',
        en: item?.getiPrompt?.en || ''
      },
      getiPromptV2: normalizeGetiPromptV2(item?.getiPromptV2 || emptyGetiPromptV2()),
      structuredTagsV3: sanitizeStructuredTagsV3(normalizedTagPayload.structuredTags || ''),
      readableVersionV3: normalizedTagPayload.readableVersion || '',
      primaryTypeDecision: normalizePrimaryTypeDecision(item?.primaryTypeDecision),
      tagPipelineVersion: String(item?.tagPipelineVersion || '').trim(),
      cacheKey: cacheMeta.cacheKey,
      cacheKeys: cacheMeta.cacheKeys,
      audioHash: cacheMeta.audioHash,
      promptHash: cacheMeta.promptHash
    };
  });
  const changed = JSON.stringify(items) !== JSON.stringify(normalizedItems);
  const normalizedLibrary = {
    ...parsed,
    items: normalizedItems
  };
  if (changed) {
    writeLibrary(normalizedLibrary);
  }
  return normalizedLibrary;
}

function writeLibrary(lib) {
  const dir = path.dirname(LIBRARY_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(LIBRARY_PATH, JSON.stringify(lib, null, 2), 'utf-8');
}

function hasConfidenceAtLeast(conf, minConf = TAG_C_CONF_THRESHOLD) {
  return typeof conf === 'number' && !Number.isNaN(conf) && conf >= minConf;
}

const TAG_STYLE_ZH_MAP = Object.freeze({
  'progressive house': '渐进浩室',
  'melodic house': '旋律浩室',
  'deep house': '深浩室',
  'electro house': '电气浩室',
  'future house': '未来浩室',
  'tropical house': '热带浩室',
  'tech house': '科技浩室',
  'house': '浩室',
  'future bass': '未来贝斯',
  'drum and bass': '鼓打贝斯',
  'drum & bass': '鼓打贝斯',
  'dnb': '鼓打贝斯',
  'synthwave': '合成器浪潮',
  'chillwave': '冷潮',
  'city pop': '城市流行',
  'neo soul': '新灵魂乐',
  'cantopop': '粤语流行',
  'mandopop': '华语流行',
  'j-pop': '日语流行',
  'k-pop': '韩语流行',
  'edm': '电子舞曲',
  'electronic dance music': '电子舞曲',
  'trance': '出神舞曲',
  'progressive trance': '渐进出神',
  'techno': '科技舞曲',
  'big room': '大房间',
  'trap': '陷阱',
  'lo-fi hip hop': '低保真嘻哈',
  'lofi hip hop': '低保真嘻哈',
  'r&b': '节奏布鲁斯',
  'pop rock': '流行摇滚',
  'pop-rock': '流行摇滚',
  'indie pop': '独立流行',
  'indie folk': '独立民谣'
});

const TAG_MOOD_ZH_MAP = Object.freeze({
  'uplifting': '上扬',
  'euphoric': '欣快',
  'energetic': '有冲劲',
  'motivational': '鼓舞',
  'dreamy': '梦幻',
  'melancholic': '惆怅',
  'nostalgic': '怀旧',
  'reflective': '沉思',
  'calm': '平静',
  'warm': '温暖',
  'bright': '明亮',
  'dark': '暗色',
  'tense': '紧张',
  'hopeful': '有希望感',
  'soothing': '舒缓',
  'peaceful': '平和',
  'romantic': '浪漫',
  'powerful': '有力',
  'emotional': '情绪饱满',
  'dramatic': '戏剧感',
  'atmospheric': '氛围感',
  'introspective': '内省',
  'aggressive': '强烈',
  'positive': '积极',
  'danceable': '适合起舞'
});

const TAG_INSTRUMENT_ZH_MAP = Object.freeze({
  'synth': '合成器',
  'synthesizer': '合成器',
  'synths': '合成器',
  'drums': '鼓组',
  'drum kit': '鼓组',
  'bass': '贝斯',
  'sub-bass': '低频贝斯',
  'electric guitar': '电吉他',
  'acoustic guitar': '原声吉他',
  'guitar': '吉他',
  'piano': '钢琴',
  'strings': '弦乐',
  'pad': '铺底音色',
  'vocal sample': '人声采样',
  'vocal samples': '人声采样',
  'vocals': '人声',
  'male vocals': '男声',
  'female vocals': '女声',
  'handclaps': '拍手',
  'claps': '拍手',
  'shaker': '沙锤',
  'flute': '长笛'
});

const TAG_TEXTURE_ZH_MAP = Object.freeze({
  'wide stereo imaging': '宽广声场',
  'wide stereo': '宽广声场',
  'bright': '明亮',
  'punchy': '强劲有力',
  'polished': '精致顺滑',
  'clean': '干净',
  'spacious': '空间感',
  'lush': '丰润',
  'airy': '轻盈通透',
  'warm': '温暖',
  'crisp': '清脆',
  'driving': '推进感强',
  'immersive': '沉浸感'
});

const TAG_VOCAL_ZH_MAP = Object.freeze({
  'chanting': '吟唱',
  'sampled vocal': '采样吟唱',
  'sampled vocals': '采样吟唱',
  'vocal sample': '采样吟唱',
  'vocal samples': '采样吟唱',
  'breathy': '气声',
  'airy': '空气感',
  'soft': '轻柔',
  'powerful': '有力',
  'emotional': '情绪化',
  'spoken': '念白',
  'falsetto': '假声',
  'humming': '哼唱'
});

const TAG_LANGUAGE_ZH_MAP = Object.freeze({
  'english': '英文',
  'mandarin': '中文',
  'chinese': '中文',
  'cantonese': '粤语',
  'japanese': '日文',
  'korean': '韩文',
  'instrumental': '无歌词'
});

function normalizeTagLookupKey(value) {
  return String(value || '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, '\'')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeTagLabelText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapTagLabelToChinese(label, category = 'general') {
  const cleaned = normalizeTagLabelText(label);
  if (!cleaned) return '';
  if (/[\u3400-\u9fff]/.test(cleaned)) return cleaned;

  const lookupKey = normalizeTagLookupKey(cleaned);
  const categoryMap = category === 'style'
    ? TAG_STYLE_ZH_MAP
    : category === 'mood'
      ? TAG_MOOD_ZH_MAP
      : category === 'instrument'
        ? TAG_INSTRUMENT_ZH_MAP
        : category === 'texture'
          ? TAG_TEXTURE_ZH_MAP
          : category === 'vocal'
            ? TAG_VOCAL_ZH_MAP
            : category === 'language'
              ? TAG_LANGUAGE_ZH_MAP
              : null;

  return categoryMap?.[lookupKey] || cleaned;
}

function normalizeTagEntry(item, category) {
  if (!item || typeof item !== 'object') return item;
  const normalizedTag = mapTagLabelToChinese(item.tag, category);
  return normalizedTag ? { ...item, tag: normalizedTag } : item;
}

function buildCaseInsensitiveReplacementRegex(source) {
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^[a-z0-9][a-z0-9\s&/+.-]*$/i.test(source)) {
    return new RegExp(`\\b${escaped}\\b`, 'gi');
  }
  return new RegExp(escaped, 'g');
}

function replaceReadableVersionTerms(text, replacements = []) {
  let nextText = String(text || '');
  const sortedPairs = replacements
    .filter(pair => pair && pair.from && pair.to && pair.from !== pair.to)
    .sort((a, b) => b.from.length - a.from.length);

  sortedPairs.forEach(pair => {
    nextText = nextText.replace(buildCaseInsensitiveReplacementRegex(pair.from), pair.to);
  });

  return nextText;
}

function normalizeStructuredTagPayloadV3(structuredTagsStr = '', readableVersionStr = '') {
  const normalizedStructuredTags = String(structuredTagsStr || '').trim();
  if (!normalizedStructuredTags) {
    return {
      structuredTags: '',
      readableVersion: String(readableVersionStr || '').trim()
    };
  }

  try {
    let str = normalizedStructuredTags;
    if (str.startsWith('```')) str = str.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const data = JSON.parse(str);
    const replacements = [];
    const rememberReplacement = (before, after) => {
      const from = normalizeTagLabelText(before);
      const to = normalizeTagLabelText(after);
      if (!from || !to || from === to) return;
      replacements.push({ from, to });
    };
    const normalizeTagArrayWithCategory = (items, category) => (items || []).map(item => {
      const normalized = normalizeTagEntry(item, category);
      rememberReplacement(item?.tag, normalized?.tag);
      return normalized;
    });

    if (Array.isArray(data['二级分类']?.['标签'])) {
      data['二级分类']['标签'] = normalizeTagArrayWithCategory(data['二级分类']['标签'], 'style');
    }
    if (Array.isArray(data['二级分类']?.['标准大类'])) {
      data['二级分类']['标准大类'] = normalizeTagArrayWithCategory(data['二级分类']['标准大类'], 'style');
    }
    if (Array.isArray(data['二级分类']?.['标准子类'])) {
      data['二级分类']['标准子类'] = normalizeTagArrayWithCategory(data['二级分类']['标准子类'], 'style');
    }
    if (Array.isArray(data['二级分类']?.['原始展示标签'])) {
      data['二级分类']['原始展示标签'] = normalizeTagArrayWithCategory(data['二级分类']['原始展示标签'], 'style');
    }
    if (Array.isArray(data['二级分类']?.['标准类目'])) {
      data['二级分类']['标准类目'] = normalizeTagArrayWithCategory(data['二级分类']['标准类目'], 'style');
    }
    if (Array.isArray(data['二级分类']?.['原始标签'])) {
      data['二级分类']['原始标签'] = normalizeTagArrayWithCategory(data['二级分类']['原始标签'], 'style');
    }
    if (Array.isArray(data['三级分类']?.['标签'])) {
      data['三级分类']['标签'] = normalizeTagArrayWithCategory(data['三级分类']['标签'], 'style');
    }
    if (Array.isArray(data['标签']?.['情绪'])) {
      data['标签']['情绪'] = normalizeTagArrayWithCategory(data['标签']['情绪'], 'mood');
    }
    if (Array.isArray(data['标签']?.['音乐参数']?.['乐器'])) {
      data['标签']['音乐参数']['乐器'] = normalizeTagArrayWithCategory(data['标签']['音乐参数']['乐器'], 'instrument');
    }
    if (Array.isArray(data['标签']?.['音乐参数']?.['质感'])) {
      data['标签']['音乐参数']['质感'] = normalizeTagArrayWithCategory(data['标签']['音乐参数']['质感'], 'texture');
    }

    if (data['标签']?.['音乐参数']?.['人声']?.['唱法']) {
      const before = data['标签']['音乐参数']['人声']['唱法'];
      const after = mapTagLabelToChinese(before, 'vocal');
      data['标签']['音乐参数']['人声']['唱法'] = after;
      rememberReplacement(before, after);
    }

    if (data['标签']?.['音乐参数']?.['语言']?.['tag']) {
      const before = data['标签']['音乐参数']['语言']['tag'];
      const after = mapTagLabelToChinese(before, 'language');
      data['标签']['音乐参数']['语言']['tag'] = after;
      rememberReplacement(before, after);
    }

    if (Array.isArray(data['场景关系'])) {
      data['场景关系'] = data['场景关系'].map(pair => {
        if (!pair || typeof pair !== 'object') return pair;
        const nextPair = { ...pair };
        if (nextPair['二级分类']?.tag) {
          const before = nextPair['二级分类'].tag;
          const after = mapTagLabelToChinese(before, 'style');
          nextPair['二级分类'] = { ...nextPair['二级分类'], tag: after };
          rememberReplacement(before, after);
        }
        if (nextPair['三级分类']?.tag) {
          const before = nextPair['三级分类'].tag;
          const after = mapTagLabelToChinese(before, 'style');
          nextPair['三级分类'] = { ...nextPair['三级分类'], tag: after };
          rememberReplacement(before, after);
        }
        return nextPair;
      });
    }

    const readableVersion = replaceReadableVersionTerms(readableVersionStr, replacements)
      .replace(/\bunknown\b/g, '未识别\/未提及');

    return {
      structuredTags: JSON.stringify(data, null, 2),
      readableVersion: readableVersion.trim()
    };
  } catch (e) {
    return {
      structuredTags: normalizedStructuredTags,
      readableVersion: String(readableVersionStr || '').trim()
    };
  }
}

function normalizeCachedTagOutput(tagOutput = {}) {
  const safeTagOutput = tagOutput && typeof tagOutput === 'object' ? tagOutput : {};
  const normalizedTagPayload = normalizeStructuredTagPayloadV3(
    safeTagOutput.structuredTagsV3 || '',
    safeTagOutput.readableVersionV3 || ''
  );

  return {
    ...safeTagOutput,
    structuredTagsV3: normalizedTagPayload.structuredTags || '',
    readableVersionV3: normalizedTagPayload.readableVersion || '',
    primaryTypeDecision: normalizePrimaryTypeDecision(safeTagOutput.primaryTypeDecision),
    tagPipelineVersion: String(safeTagOutput.tagPipelineVersion || '').trim()
  };
}

function hasCurrentTagPipelineVersion(tagOutput = {}) {
  return String(tagOutput?.tagPipelineVersion || '').trim() === TAG_C_PIPELINE_VERSION;
}

function sanitizeTagArray(items, minConf = TAG_C_CONF_THRESHOLD) {
  return (items || [])
    .map(item => {
      if (!item || typeof item !== 'object') return item;
      return {
        ...item,
        tag: normalizeTagLabelText(item.tag)
      };
    })
    .filter(item =>
      item
      && item.tag
      && item.tag !== 'unknown'
      && hasConfidenceAtLeast(item.conf, minConf)
    );
}

function sanitizeConfObject(entry, minConf = TAG_C_CONF_THRESHOLD) {
  if (!entry || typeof entry !== 'object') return null;
  return hasConfidenceAtLeast(entry.conf, minConf) ? entry : null;
}

function sanitizeStructuredTagsV3(structuredTagsStr, minConf = TAG_C_CONF_THRESHOLD) {
  if (!structuredTagsStr) return '';
  try {
    const normalizedPayload = normalizeStructuredTagPayloadV3(structuredTagsStr);
    let str = normalizedPayload.structuredTags.trim();
    if (str.startsWith('```')) str = str.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const data = JSON.parse(str);

    if (data['一级分类'] && !hasConfidenceAtLeast(data['一级分类']['conf'], minConf)) {
      delete data['一级分类'];
    }

    if (data['二级分类']) {
      if (Array.isArray(data['二级分类']['标签'])) data['二级分类']['标签'] = sanitizeTagArray(data['二级分类']['标签'], minConf);
      if (Array.isArray(data['二级分类']['标准大类'])) data['二级分类']['标准大类'] = sanitizeTagArray(data['二级分类']['标准大类'], minConf);
      if (Array.isArray(data['二级分类']['标准子类'])) data['二级分类']['标准子类'] = sanitizeTagArray(data['二级分类']['标准子类'], minConf);
      if (Array.isArray(data['二级分类']['原始展示标签'])) data['二级分类']['原始展示标签'] = sanitizeTagArray(data['二级分类']['原始展示标签'], minConf);
      if (Array.isArray(data['二级分类']['标准类目'])) data['二级分类']['标准类目'] = sanitizeTagArray(data['二级分类']['标准类目'], minConf);
      if (Array.isArray(data['二级分类']['原始标签'])) data['二级分类']['原始标签'] = sanitizeTagArray(data['二级分类']['原始标签'], minConf);
    }

    if (data['三级分类'] && Array.isArray(data['三级分类']['标签'])) {
      data['三级分类']['标签'] = sanitizeTagArray(data['三级分类']['标签'], minConf);
    }

    if (data['标签']) {
      if (Array.isArray(data['标签']['使用场景'])) data['标签']['使用场景'] = sanitizeTagArray(data['标签']['使用场景'], minConf);
      if (Array.isArray(data['标签']['情绪'])) data['标签']['情绪'] = sanitizeTagArray(data['标签']['情绪'], minConf);
      if (data['标签']['音乐参数'] && Array.isArray(data['标签']['音乐参数']['乐器'])) {
        data['标签']['音乐参数']['乐器'] = sanitizeTagArray(data['标签']['音乐参数']['乐器'], minConf);
      }
      if (data['标签']['音乐参数'] && Array.isArray(data['标签']['音乐参数']['质感'])) {
        data['标签']['音乐参数']['质感'] = sanitizeTagArray(data['标签']['音乐参数']['质感'], minConf);
      }
      if (data['标签']['音乐参数']) {
        const musicParams = data['标签']['音乐参数'];
        if (!sanitizeConfObject(musicParams['BPM'], minConf)) delete musicParams['BPM'];
        if (!sanitizeConfObject(musicParams['拍号'], minConf)) delete musicParams['拍号'];
        if (!sanitizeConfObject(musicParams['调号'], minConf)) delete musicParams['调号'];
        if (!sanitizeConfObject(musicParams['大小调'], minConf)) delete musicParams['大小调'];
        if (!sanitizeConfObject(musicParams['人声'], minConf)) delete musicParams['人声'];
        if (!sanitizeConfObject(musicParams['语言'], minConf)) delete musicParams['语言'];
        if (!sanitizeConfObject(musicParams['能量'], minConf)) delete musicParams['能量'];
      }
    }

    if (Array.isArray(data['场景关系'])) {
      data['场景关系'] = data['场景关系'].filter(pair =>
        pair
        && pair['二级分类']
        && pair['三级分类']
        && pair['二级分类'].tag
        && pair['三级分类'].tag
        && pair['二级分类'].tag !== 'unknown'
        && pair['三级分类'].tag !== 'unknown'
        && hasConfidenceAtLeast(pair['二级分类'].conf, TAG_C_SCENE_RELATION_THRESHOLD)
        && hasConfidenceAtLeast(pair['三级分类'].conf, TAG_C_SCENE_RELATION_THRESHOLD)
      );
    }

    return JSON.stringify(data, null, 2);
  } catch (e) {
    console.error('Failed to sanitize structuredTagsV3:', e.message);
    return structuredTagsStr;
  }
}

function migrateLibraryTagCConfidence() {
  if (!fs.existsSync(LIBRARY_PATH)) return;
  try {
    const raw = fs.readFileSync(LIBRARY_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const normalizedItems = items.map(item => {
      const normalizedTagPayload = normalizeStructuredTagPayloadV3(item?.structuredTagsV3 || '', item?.readableVersionV3 || '');
      return {
        ...item,
        structuredTagsV3: sanitizeStructuredTagsV3(normalizedTagPayload.structuredTags || ''),
        readableVersionV3: normalizedTagPayload.readableVersion || '',
      };
    });
    if (JSON.stringify(items) !== JSON.stringify(normalizedItems)) {
      writeLibrary({
        ...parsed,
        items: normalizedItems
      });
    }
  } catch (e) {
    console.error('Library migration failed:', e.message);
  }
}

migrateLibraryTagCConfidence();

function summarizeTextForLog(text, maxLength = 220) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength)}...`
    : normalized;
}

function extractLibraryFields(structuredTagsStr) {
  const defaults = {
    primaryType: 'unknown',
    primaryTypeConf: 0,
    secondaryDimension: 'unknown',
    secondaryTags: [],
    moodTags: [],
    instrumentTags: []
  };
  try {
    let str = structuredTagsStr.trim();
    if (str.startsWith('```')) str = str.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const data = JSON.parse(str);
    if (data['一级分类']) {
      defaults.primaryType = data['一级分类']['类型'] || 'unknown';
      defaults.primaryTypeConf = data['一级分类']['conf'] || 0;
    }
    if (data['二级分类']) {
      defaults.secondaryDimension = data['二级分类']['分类维度'] || 'unknown';
      defaults.secondaryTags = (data['二级分类']['标签'] || []).filter(t => t.tag && t.tag !== 'unknown');
    }
    if (data['标签']) {
      defaults.moodTags = (data['标签']['情绪'] || []).filter(t => t.tag && t.tag !== 'unknown');
      if (data['标签']['音乐参数']) {
        defaults.instrumentTags = (data['标签']['音乐参数']['乐器'] || []).filter(t => t.tag && t.tag !== 'unknown');
      }
    }
  } catch (e) {
    console.error('Failed to extract library fields:', e.message);
  }
  return defaults;
}

// Keep a conservative 7MB upload limit for now.
// This avoids hitting the existing base64 payload ceiling and keeps UI/server validation aligned.
const MODEL_SIZE_LIMITS = {
  'qwen3-omni-30b-a3b-captioner': 7 * 1024 * 1024,
  'qwen3.5-omni-plus': 7 * 1024 * 1024,
  'qwen3.5-omni-flash': 7 * 1024 * 1024,
  'qwen-omni-turbo':  7 * 1024 * 1024
};
const DEFAULT_MAX_FILE_SIZE = 7 * 1024 * 1024;
const TEMP_AUDIO_ROUTE_PREFIX = '/_temp/audio';
const TEMP_AUDIO_TTL_MS = 30 * 60 * 1000;
const tempPublicAudioStore = new Map();

const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: DEFAULT_MAX_FILE_SIZE }
});

// Multer error handler wrapper
function handleMulterError(err, req, res, next) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        error: `文件太大 (${(req.headers['content-length'] / 1024 / 1024).toFixed(1)}MB)，请上传小于 ${(DEFAULT_MAX_FILE_SIZE / 1024 / 1024).toFixed(0)}MB 的音频文件`
      });
    }
    return res.status(400).json({ error: err.message });
  }
  next(err);
}

app.use(cors());
app.use(express.json());
app.use(express.static('public', { etag: false, lastModified: false, setHeaders: (res) => res.set('Cache-Control', 'no-store') }));

setInterval(() => {
  const now = Date.now();
  for (const [token, item] of tempPublicAudioStore.entries()) {
    if (item.expiresAt <= now) {
      tempPublicAudioStore.delete(token);
      if (item.filePath && fs.existsSync(item.filePath)) {
        fs.unlink(item.filePath, () => {});
      }
    }
  }
}, 60 * 1000).unref();

app.get(`${TEMP_AUDIO_ROUTE_PREFIX}/:token`, (req, res) => {
  const record = tempPublicAudioStore.get(req.params.token);
  if (!record) {
    return res.status(404).send('Not found');
  }
  if (record.expiresAt <= Date.now()) {
    tempPublicAudioStore.delete(req.params.token);
    if (record.filePath && fs.existsSync(record.filePath)) {
      fs.unlink(record.filePath, () => {});
    }
    return res.status(410).send('Expired');
  }
  if (!record.filePath || !fs.existsSync(record.filePath)) {
    tempPublicAudioStore.delete(req.params.token);
    return res.status(404).send('Missing file');
  }

  res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(record.originalName || 'audio')}"`);
  fs.createReadStream(record.filePath).pipe(res);
});

// 描述优化的 prompt 模板（带标签版，歌曲）
const DESC_OPT_PROMPT_SONG = `你将收到一段由音频模型生成的"原始音频描述"，以及一份已分析好的"结构化标签 JSON"。请基于这两份材料，写出一段口语化的音乐介绍。

【语气】像朋友推荐一首歌时的口吻——自然、有温度、不端着，但也不浮夸。避免翻译腔和乐评腔。

【结构：3段，每段2-4句】
- 第1段：这是一首什么风格的歌，整体给人什么感觉（情绪基调）
- 第2段：人声和演唱是什么样的（唱法、声线、歌词传达的意境），编曲上有什么亮点（乐器、音色、节奏）
- 第3段：听这首歌的感受——它能带来什么样的情绪体验或画面感

【重要约束】
- 风格、情绪、乐器等判断必须与标签 JSON 保持一致，不要自行发挥
- 不要写"适合XX场景使用"，场景信息由标签区域承担
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔`;

// 描述优化的 prompt 模板（带标签版，配乐）
const DESC_OPT_PROMPT_BGM = `你将收到一段由音频模型生成的"原始音频描述"，以及一份已分析好的"结构化标签 JSON"。请基于这两份材料，写出一段口语化的音乐介绍。

【语气】像朋友推荐一段好听的纯音乐时的口吻——自然、有画面感，但不过度文艺。避免翻译腔。

【结构：3段，每段2-4句】
- 第1段：这是什么类型的纯音乐/配乐，整体营造了什么样的氛围
- 第2段：乐器编排和音色质感的特点——用了哪些乐器、声音层次怎么铺开的、有什么听觉上的亮点
- 第3段：适合用在什么场景，能给画面或内容带来什么样的情绪加成

【重要约束】
- 风格、情绪、乐器等判断必须与标签 JSON 保持一致，不要自行发挥
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔`;

// 描述优化的 prompt 模板（无标签降级版）
const DESC_OPT_PROMPT_FALLBACK = `你将收到一段由音频模型生成的"原始音频描述"。请将其改写为更口语化、结构化的表达。

【语气】像朋友推荐音乐时的口吻——自然、有温度，避免翻译腔和乐评腔。

【结构：3段，每段2-4句】
- 第1段：这是什么类型的音乐，整体感觉如何
- 第2段：编曲和声音的特点（乐器、情绪、演唱方式等亮点）
- 第3段：听感体验——能带来什么样的情绪或画面感

【重要约束】
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔

【原始描述】`;

// 标签转换的 prompt 模板
const TAG_EXTRACTION_PROMPT = `你将收到一段由音频模型生成的"音频描述"（可能中英混杂）。请只依据该描述做抽取与归类，不要补充未提及的信息；不确定就填 "unknown"。对关键结论给出 conf（0~1）。

【一级分类规则（MECE，互斥且穷尽）】
- 歌曲：有人声演唱（歌词/演唱/人声/主唱/说唱/合唱/vocal/lyrics/rap/singer）
- 配乐：无人声（纯音乐/instrumental/配乐/background music/soundtrack/cinematic/score）
- 判定优先级：有明确人声演唱证据 → 歌曲；明确无人声 → 配乐

【二级分类规则】
- 若一级=歌曲 → 二级为"音乐风格"，如：流行(Pop)、摇滚(Rock)、电子(Electronic)、R&B、嘻哈(Hip-Hop)、民谣(Folk)、爵士(Jazz)、古典(Classical)、乡村(Country)、金属(Metal)、朋克(Punk)、灵魂(Soul)、雷鬼(Reggae)、布鲁斯(Blues)、拉丁(Latin)、世界音乐(World)等
- 若一级=配乐 → 二级为"使用场景"，如：游戏配乐、影视配乐、广告配乐、短视频配乐、播客配乐、有声书配乐、冥想/放松、运动健身、婚礼/庆典、教育/培训等

【配乐使用场景映射】
- commercials/advertising/TV ads/marketing/promo/corporate → 广告配乐
- film/movie/trailer/documentary/cinematic/soundtrack/score → 影视配乐
- game/gaming/gameplay/battle/menu/explore → 游戏配乐
- vlog/short video/social media/TikTok → 短视频配乐
- podcast/talk show → 播客配乐
- meditation/relaxation/spa/yoga → 冥想/放松
- 以上都没有但仍是配乐 → 其他

【标签抽取规范】
- 所有标签必须只输出中文，禁止出现英文、禁止加英文括号。如：只写"沉思"不写"contemplative（沉思的）"，只写"原声吉他"不写"原声吉他(Acoustic Guitar)"
- BPM/拍号/调号/大小调：描述里有就抽取；没有就 unknown（不要猜）
- 情绪标签≤6、乐器≤8、使用场景≤5

【反推提示词规范】
- 根据分析结果，反推出"如果要用 AI 音乐生成工具（Suno）生成这首音频，应该写什么提示词"
- 中文提示词：自然语言描述，包含风格、情绪、乐器、节奏等关键信息，≤200字
- 英文提示词：适用于 Suno/Udio 等工具的 style prompt，≤200字符，只用描述中出现或能严格推出的信息

【反推提示词v2规范】（基于 Suno 官方 GETI 法则）
- 严格遵循 GETI 法则：G (流派) + E (情绪/能量) + T (质感/乐器) + I (意图/结构/风格/速度)

- 英文v2格式（逗号分隔，严格按 GETI 顺序）：
  - G (Genre 流派): [Primary Genre], [Sub-genre] 如: Pop, Synth-pop / Rock, Alternative
  - E (Energy 情绪/能量): [Mood/Vibe] 如: Upbeat, Melancholic, Chill, Energetic
  - T (Texture 质感/乐器): [Instrument 1], [Instrument 2], [Timbre] 如: Synth, Electric guitar, Polished
  - I (Intent 意图/结构/风格/速度): [Structure], [Vocals], [Style], [Tempo] 如: Catchy melody, Female vocals, Modern production, Mid-tempo

- 英文v2示例（注意 Tempo 在最后）：
  - Pop, Synth-pop, Upbeat, Synth, Electric guitar, Polished, Catchy melody, Female vocals, Mid-tempo
  - Rock, Alternative, Melancholic, Electric guitar, Drums, Raw, Male vocals, Gritty, Slow
  - Electronic, House, Energetic, Synth, Bass, Driving beat, Instrumental, Club-ready, Fast

- 中文v2：对应英文的中文说明，按 GETI 结构描述
  - 格式：[主类型]·[子类型]，[情绪]，[乐器1]+[乐器2]，[质感]，[结构特征]，[人声类型]，[制作风格]，[速度]
  - 示例：流行·合成器流行，欢快积极，合成器+电吉他，精致音质，抓耳旋律，女声，现代制作，中速
  - 速度选项：慢速/中速/快速/快节奏/缓速 (Slow/Mid-tempo/Fast/Driving beat/Gradual)

- 注意事项：
  - 逗号分隔，每个标签首字母大写
  - 流派优先（G在前），情绪次之（E第二），乐器质感第三（T第三），结构意图速度最后（I最后，Tempo放在I末尾）
  - 只使用音频描述中明确提及或可严格推断的信息

【输出格式（必须严格遵守）】
1) 第一段：先输出"一个完整 JSON 对象"，不要用\`\`\`包裹，不要加任何前缀或解释
2) JSON 结束后，换行输出分隔行：-----可读版-----
3) 第二段：输出"可读版"（Markdown），内容必须与 JSON 一致，不得新增未在 JSON/描述中出现的信息
4) 可读版里把 unknown 用"未识别/未提及"表达；空数组用"无/未识别"表达
5) 置信度文字映射（可读版使用）：
   conf≥0.90=极高；0.75-0.89=较高；0.60-0.74=中等；0.40-0.59=较低；<0.40=低

【JSON 结构（字段不可缺，可为 unknown/空数组）】
{
  "一级分类": {
    "类型": "歌曲|配乐",
    "conf": 0,
    "有人声": true,
    "判定依据": "string"
  },
  "二级分类": {
    "分类维度": "音乐风格|使用场景",
    "标签": [{"tag": "string", "conf": 0}]
  },
  "标签": {
    "使用场景": [{"tag": "string", "conf": 0}],
    "情绪": [{"tag": "string", "conf": 0}],
    "音乐参数": {
      "BPM": {"值": "number|range|unknown", "conf": 0},
      "拍号": {"值": "4/4|3/4|6/8|unknown", "conf": 0},
      "调号": {"值": "C|D#m|unknown", "conf": 0},
      "大小调": {"值": "大调|小调|unknown", "conf": 0},
      "乐器": [{"tag": "string", "conf": 0}],
      "人声": {"唱法": "流行唱|说唱|吟唱|合唱|气声|unknown", "conf": 0},
      "语言": {"tag": "中文|英文|日文|无歌词|unknown", "conf": 0},
      "能量": {"值": "低|中低|中|中高|高|unknown", "conf": 0},
      "质感": [{"tag": "lofi|干净|复古|电影感|空灵|温暖|unknown", "conf": 0}]
    }
  },
  "反推提示词": {
    "中文": "string",
    "英文": "string"
  },
  "反推提示词v2": {
    "中文": "string",
    "英文": "string"
  },
  "备注": ["string"]
}

【可读版输出结构（Markdown，固定这些小节标题）】
- 一句话结论（用 1 句总结：一级分类 + 二级分类 + 核心情绪）
- 分类（一级分类 → 二级分类，展示判定依据）
- 标签
  - 使用场景
  - 情绪
  - 音乐参数（BPM、拍号、调号、大小调、乐器、人声、语言、能量、质感）
- 反推提示词（中文 + 英文）
- 反推提示词v2（Suno 专业版：中文 + 英文）
- 备注（把不确定点用 1-2 条列出来）

【音频描述】
`;

const TAG_EXTRACTION_PROMPT_V2 = `你将收到一段由音频模型生成的"音频描述"（可能中英混杂）。请输出“标签版本B”：保留固定的大框架，但允许具体标签更灵活、更细。

【核心目标】
- 一级分类固定：只能是“歌曲”或“配乐”
- 二级分类维度固定：
  - 若一级=歌曲 → 二级维度固定为“音乐风格”
  - 若一级=配乐 → 二级维度固定为“使用场景”
- 具体标签要分成两层：
  - 标准类目：相对稳定、宽口径，用于筛选、统计、聚类
  - 原始标签：更细、更贴切、更有描述性的自由标签，用于展示

【重要原则】
- 原始标签允许更灵活，不要被固定枚举限制住
- 标准类目要相对收敛，便于归类，但也不要机械套模板
- 原始标签应尽量比标准类目更具体
- 只依据描述中明确出现或可严格推断的信息；不要凭空脑补
- 标签优先输出中文；若某些风格词的惯用写法本身就是英文或中英混用（如 City Pop、Synthwave），可以保留

【二级分类输出要求】
- 若一级=歌曲：
  - 标准类目：输出 1-3 个较稳定的大类，如“流行”“电子流行”“民谣”“R&B”“嘻哈”“摇滚”“爵士”“国风”“另类/实验”等
  - 原始标签：输出 1-4 个更细的风格词，如“梦核流行”“氛围电子流行”“City Pop”“合成器民谣”
- 若一级=配乐：
  - 标准类目：输出 1-3 个较稳定的场景类目，如“影视配乐”“游戏配乐”“广告配乐”“短视频配乐”“播客/旁白”“冥想/疗愈”“纪录片”“品牌宣传”等
  - 原始标签：输出 1-4 个更具体的场景短语，如“治愈系vlog”“悬疑短片旁白”“游戏主界面”“品牌广告开场”

【其他标签】
- 情绪标签 ≤ 6
- 乐器标签 ≤ 8
- BPM/拍号/调号/大小调：描述里有就抽取，没有就 unknown

【输出格式（必须严格遵守）】
1) 第一段：先输出一个完整 JSON 对象，不要用代码块包裹，不要加解释
2) JSON 结束后，换行输出分隔行：-----可读版-----
3) 第二段：输出可读版 Markdown，内容必须与 JSON 一致

【JSON 结构（字段不可缺，可为 unknown/空数组）】
{
  "一级分类": {
    "类型": "歌曲|配乐|unknown",
    "conf": 0,
    "有人声": true,
    "判定依据": "string"
  },
  "二级分类": {
    "分类维度": "音乐风格|使用场景|unknown",
    "标准类目": [{"tag": "string", "conf": 0}],
    "原始标签": [{"tag": "string", "conf": 0}],
    "说明": "string"
  },
  "标签": {
    "情绪": [{"tag": "string", "conf": 0}],
    "音乐参数": {
      "BPM": {"值": "number|range|unknown", "conf": 0},
      "拍号": {"值": "4/4|3/4|6/8|unknown", "conf": 0},
      "调号": {"值": "C|D#m|unknown", "conf": 0},
      "大小调": {"值": "大调|小调|unknown", "conf": 0},
      "乐器": [{"tag": "string", "conf": 0}],
      "人声": {"唱法": "流行唱|说唱|吟唱|合唱|气声|unknown", "conf": 0},
      "语言": {"tag": "中文|英文|日文|无歌词|unknown", "conf": 0},
      "能量": {"值": "低|中低|中|中高|高|unknown", "conf": 0},
      "质感": [{"tag": "string", "conf": 0}]
    }
  },
  "备注": ["string"]
}

【可读版输出结构（Markdown）】
- 一句话结论
- 分类
  - 一级分类
  - 二级分类维度
  - 标准类目
  - 原始标签
- 标签
  - 情绪
  - 音乐参数（BPM、拍号、调号、大小调、乐器、人声、语言、能量、质感）
- 备注

【音频描述】
`;

const TAG_EXTRACTION_PROMPT_V3 = `你将收到一段由音频模型生成的"音频描述"（可能中英混杂）。请输出“标签版本C”：它的目标是更符合普通人的理解方式，也更适合做“点击标签查同类音乐”。

【版本C目标】
- 一级分类固定：只能是“歌曲”或“配乐”
- 二级分类固定：
  - 若一级=歌曲 → 二级分类维度固定为“风格”
  - 若一级=配乐 → 二级分类维度固定为“使用场景”
- 只有“配乐”需要三级分类：
  - 三级分类用于进一步细分配乐题材、功能或叙事方向
  - 例如：影视配乐 -> 武侠 / 悬疑 / 爱情 / 史诗
  - 例如：游戏配乐 -> 主界面 / 探索 / 战斗 / Boss
- 标签层保留：
  - 情绪
  - 乐器
- 音乐参数（BPM、调号、大小调等）只做信息展示，不作为主点击标签

【核心原则】
- 歌曲的二级分类要直接写“具体风格”，不要只给过大的空泛词
- 配乐的二级分类要先给“使用场景大类”，再用三级分类细化
- 配乐的三级分类必须从属于二级分类，二者必须有明确父子关系，不能各说各话
- 三级分类优先表达“题材细分 / 功能细分 / 桥段细分”，不要用纯情绪词代替三级分类
- 歌曲通常不要额外造“细节风格”层级
- 情绪、乐器要尽量用稳定、可复用的中文词
- 标签字段默认输出中文，不要直接输出英文情绪词或英文风格词
- 如果原文出现 Progressive House、Future Bass、Drum and Bass 这类英文流派名，优先改写成常见中文名，如“渐进浩室 / 未来贝斯 / 鼓打贝斯”
- 只有当某个风格词在中文里确实没有稳定叫法时，才允许保留英文；但不要整组标签都留成英文
- 可读版里的风格、情绪、乐器、质感也必须与 JSON 对齐，优先写中文，不要前面是中文结论、后面标签却是英文列表
- 像“童趣、温柔、紧张、史诗、空灵”这类词默认归入“情绪”，不要放进三级分类
- 上面的二级/三级示例只是参考，不是固定枚举；只要符合音频描述，你可以输出更贴切的新词
- 只依据描述中明确出现或可严格推断的信息，不要脑补

【歌曲示例】
- 一级分类：歌曲
- 二级分类（风格）：City Pop、合成器流行、独立民谣、Neo Soul、电子舞曲
- 三级分类：空数组
- 标签：
  - 情绪：温柔、惆怅、轻盈、明亮
  - 乐器：合成器、电吉他、鼓组、贝斯

【配乐示例】
- 一级分类：配乐
- 二级分类（使用场景）：影视配乐、游戏配乐、广告配乐、短视频配乐、纪录片配乐、播客/旁白、疗愈/放松
- 三级分类：武侠、悬疑、主界面、探索、战斗、品牌广告、产品展示、vlog日常、冥想
- 标签：
  - 情绪：史诗、紧张、温柔、希望感、空灵
  - 乐器：钢琴、弦乐、古筝、电吉他、合成器、鼓组

【父子关系示例】
- 正确：影视配乐 -> 武侠
- 正确：影视配乐 -> 悬疑
- 正确：游戏配乐 -> 主界面
- 正确：儿童内容配乐 -> 动画片头
- 正确：儿童内容配乐 -> 启蒙教学
- 错误：儿童内容配乐 -> 童趣
- 错误：影视配乐 -> 温柔
- 错误：游戏配乐 -> 史诗

【分类边界】
- 二级分类回答“这是哪一类配乐”
- 三级分类回答“这类配乐里的具体题材/功能是什么”
- 情绪回答“它给人的感受是什么”
- 如果存在多个二级和多个三级，必须明确写出一一对应关系，不要只给两个散列表
- 如果识别到多组关系，必须拆成多条“场景关系”记录，例如：
  - 广告配乐 -> 产品展示
  - 游戏配乐 -> 战斗
  不能输出成：
  - 广告配乐 / 游戏配乐
  - 产品展示 / 战斗

【输出格式（必须严格遵守）】
1) 第一段：先输出一个完整 JSON 对象，不要用代码块包裹，不要加解释
2) JSON 结束后，换行输出分隔行：-----可读版-----
3) 第二段：输出可读版 Markdown，内容必须与 JSON 一致

【JSON 结构（字段不可缺，可为 unknown/空数组）】
{
  "一级分类": {
    "类型": "歌曲|配乐|unknown",
    "conf": 0,
    "有人声": true,
    "判定依据": "string"
  },
  "二级分类": {
    "分类维度": "风格|使用场景|unknown",
    "标签": [{"tag": "string", "conf": 0}],
    "说明": "string"
  },
  "三级分类": {
    "分类维度": "题材细分|功能细分|unknown",
    "标签": [{"tag": "string", "conf": 0}],
    "说明": "string",
    "父级关系说明": "string"
  },
  "场景关系": [
    {
      "二级分类": {"tag": "string", "conf": 0},
      "三级分类": {"tag": "string|unknown", "conf": 0}
    }
  ],
  "标签": {
    "情绪": [{"tag": "string", "conf": 0}],
    "音乐参数": {
      "BPM": {"值": "number|range|unknown", "conf": 0},
      "拍号": {"值": "4/4|3/4|6/8|unknown", "conf": 0},
      "调号": {"值": "C|D#m|unknown", "conf": 0},
      "大小调": {"值": "大调|小调|unknown", "conf": 0},
      "乐器": [{"tag": "string", "conf": 0}],
      "人声": {"唱法": "流行唱|说唱|吟唱|合唱|气声|unknown", "conf": 0},
      "语言": {"tag": "中文|英文|日文|无歌词|unknown", "conf": 0},
      "能量": {"值": "低|中低|中|中高|高|unknown", "conf": 0},
      "质感": [{"tag": "string", "conf": 0}]
    }
  },
  "备注": ["string"]
}

【可读版输出结构（Markdown）】
- 一句话结论
- 分类
  - 一级分类
  - 二级分类维度
  - 二级分类标签
  - 三级分类
  - 三级分类与二级分类关系说明
  - 场景关系
- 标签
  - 情绪
  - 乐器
  - 音乐参数（BPM、拍号、调号、大小调、人声、语言、能量、质感）
- 备注

【音频描述】
`;

const DEFAULT_OMNI_PROMPT = '请详细描述这段音频的音乐风格、情绪基调、主要乐器、人声特征（有无人声、唱法、语言）、节奏速度、音色质感，以及整体听感。';

const LYRIC_STRUCTURE_PROMPT = `你将收到两份材料：
1. Omni 对音频的原始音乐理解
2. ASR 转写出来的人声/歌词文本

请把它们融合成一份“歌词结构稿”。这份结果不是散文描述，而是面向创作、整理、理解用的结构化稿件。

【总目标】
- 输出必须是“带元信息的 section header + 段落内容”的格式
- section header 不要只写 [Verse 1] 这种裸标题，必须尽量补足以下信息中的 2-4 项：
  - Mood
  - Energy
  - Instrument
  - Vocal
- 推荐格式：
  - [Intro - Mood Calm, Instrument Flute Solo]
  - [Verse 1 - Energy Low, Vocal Soft]
  - [Chorus - Energy High, Vocal Powerful]
  - [Interlude - Mood Melancholic, Instrument Piano + Strings]
  - [Outro - Energy Fade, Instrument Ambient Pad]
- 每个段落下面可以包含：
  - 乐器、编排、能量变化：用英文方括号，例如 [clean electric guitar arpeggio]
  - 哼唱、拟声、ad-lib：用圆括号，例如 (Humming) (Mmm...) (Ya-la-la-la...)
  - 歌词正文：直接按原语言输出
  - 如果该段是纯乐器段落，可用中文括号说明，例如（纯乐器前奏）、（纯乐器间奏）、（纯乐器收尾）

【硬性规则】
- 不要凭空编造歌词
- 只有 ASR 明确识别出的歌词，才允许写进正文
- 如果歌词不完整或有明显听不清的地方，可以只写清楚的部分，不要硬补
- Omni 提供的是“音乐理解”，ASR 提供的是“文本内容”；两者冲突时，歌词以 ASR 为准，乐器/结构/情绪以 Omni 为准
- 如果是纯音乐或几乎没有可识别歌词，可以输出 [Instrumental]，并继续按带元信息的段落格式写乐器、情绪、能量变化
- 如果无法可靠判断主歌副歌结构，可以使用：
  - [Main Theme - Mood ..., Instrument ...]
  - [Variation - Energy ..., Instrument ...]
  - [Solo Section - Energy ..., Instrument ...]
  - [Outro - Energy Fade, Instrument ...]
- 如果可以判断常规流行歌结构，优先使用：
  - [Intro - ...]
  - [Verse 1 - ...]
  - [Pre-Chorus - ...]
  - [Chorus - ...]
  - [Verse 2 - ...]
  - [Bridge - ...]
  - [Final Chorus - ...]
  - [Outro - ...]
- header 内的元信息必须尽量具体：
  - Mood: Calm / Warm / Melancholic / Tense / Dreamy / Bright / Dark
  - Energy: Low / Rising / Medium / High / Peak / Fade
  - Instrument: Piano / Guitar / Strings / Synth / Bass / Drums / Flute / Pad 等
  - Vocal: Soft / Airy / Powerful / Emotional / Whispered / Falsetto / Spoken 等
- 如果某一项没有可靠依据，就不要硬写；但不要把所有 header 都写成裸标题

【输出风格】
- 只输出最终结构稿，不要解释
- 一行一个信息点
- 不要写“可能”“大概”“推测”
- 不要附加总结、结尾、提示语
- 优先让每个 section header 看起来像“结构 + 翻译注释”的结合体，而不是只有段落名
- 不要把所有信息都塞进 header；header 只放 2-4 个最关键的 meta，细节继续放在该段下面

【输出示意】
[Intro - Mood Calm, Instrument Flute Solo]
（纯乐器前奏）

[Verse 1 - Energy Low, Vocal Soft]
[fingerpicked acoustic guitar]
这里是歌词正文

[Pre-Chorus - Energy Rising, Vocal Emotional]
[strings enter softly]
这里是歌词正文

[Chorus - Energy High, Vocal Powerful]
[full drums and bass]
这里是歌词正文

[Outro - Energy Fade, Instrument Piano]
（纯乐器收尾）

【材料 1：Omni 原始音乐理解】
{{RAW_OMNI}}

【材料 2：ASR 转写文本】
{{ASR_TRANSCRIPT}}
`;

const LYRIC_STRUCTURE_JSON_PROMPT = `你将收到两份材料：
1. Omni 对音频的原始音乐理解
2. ASR 转写出来的人声/歌词文本

请先不要直接输出最终结构稿，而是先生成一份“歌词结构 JSON”。

【目标】
- 这份 JSON 要作为后续渲染歌词结构稿的中间数据
- 歌词正文只允许来自 ASR
- 乐器、情绪、能量、唱法主要来自 Omni 原始音乐理解
- 如果 ASR 没有可靠歌词，可以保留空 lyrics，并把段落做成器乐段

【输出要求】
- 只输出一个 JSON 对象
- 不要加 markdown 代码块
- 不要加任何解释、前言、总结

【JSON 结构】
{
  "sections": [
    {
      "type": "intro|verse|pre-chorus|chorus|bridge|interlude|outro|instrumental|main-theme|variation|solo-section|other",
      "title": "Intro|Verse 1|Chorus|...",
      "meta": {
        "mood": "Calm|Warm|Melancholic|Tense|Dreamy|Bright|Dark|",
        "energy": "Low|Rising|Medium|High|Peak|Fade|",
        "instrument": "Piano|Guitar|Strings|Synth|Bass|Drums|Flute|Pad|",
        "vocal": "Soft|Airy|Powerful|Emotional|Whispered|Falsetto|Spoken|Humming|"
      },
      "stageDirections": [
        "[clean electric guitar arpeggio]",
        "(Humming)",
        "（纯乐器前奏）"
      ],
      "lyrics": [
        "歌词第一行",
        "歌词第二行"
      ]
    }
  ]
}

【硬性规则】
- section 至少 1 个，最多 12 个
- title 必填
- meta 必须存在，但没有依据的字段可留空字符串
- stageDirections 必须是字符串数组，没有就输出 []
- lyrics 必须是字符串数组，没有就输出 []
- 不要凭空编造歌词
- 只有 ASR 明确识别出的歌词，才允许写进 lyrics
- 如果某段是纯乐器段，可在 stageDirections 中写：` + '（纯乐器前奏）' + ` / ` + '（纯乐器间奏）' + ` / ` + '（纯乐器收尾）' + `
- 如果无法可靠判断主歌副歌结构，允许使用 Main Theme / Variation / Solo Section
- 如果能判断常规流行歌结构，优先使用 Intro / Verse / Pre-Chorus / Chorus / Bridge / Outro

【材料 1：Omni 原始音乐理解】
{{RAW_OMNI}}

【材料 2：ASR 转写文本】
{{ASR_TRANSCRIPT}}
`;

const LYRIC_STAGE_DIRECTION_TRANSLATION_PROMPT = `你将收到一组从歌词结构里抽出来的 stage direction。请只把这些短句翻成适合普通用户理解的简洁中文。

【任务目标】
- 只处理 stage direction，不处理歌词正文
- 优先做“直译 + 轻微润色”
- 不要写成长解释
- 不要输出“直译：”“编曲逻辑：”“这句话的意思是”这类标签

【风格要求】
- 保持简洁，像给用户看的中文标签解释
- 常见音乐术语直接翻成自然中文，例如：
  - soft piano arpeggio -> 柔和的钢琴分解和弦
  - strings enter softly -> 弦乐轻轻加入
  - warm bass pulse -> 温暖的低频脉冲推动
- 如果原句已经是中文或很接近中文，只做轻微整理
- 不要编造原文里没有的信息

【输出要求】
- 只输出一个 JSON 对象
- 不要加 markdown 代码块
- 不要加前言或总结
- explanations 的顺序必须和输入 items 完全一致

【输出 JSON】
{
  "explanations": [
    "第 1 条的中文",
    "第 2 条的中文"
  ]
}

【待处理 items】
{{STAGE_DIRECTION_ITEMS}}
`;

const LEGACY_ANNOTATION_FROM_DESCRIPTION_PROMPT = `你将收到一段由音频模型生成的"原始音频描述"。请不要重复这段描述，而是把它整理成“扩展标注版”。

【总目标】
- 输入是原始文字A，不是直接听音频
- 你要根据这段原始文字A，整理出更像创作参考/结构标注的版本
- 它应该比普通描述更结构化，更像段落、乐器、人声、能量变化的标注稿

【输出规则】
- 只输出标注结果，不要写前言、解释、总结
- 尽量按段落组织内容，段落名使用英文方括号，例如：
  - [Instrumental]
  - [Intro]
  - [Verse 1]
  - [Pre-Chorus]
  - [Chorus]
  - [Bridge]
  - [Interlude]
  - [Outro]
- 如果原始描述明确显示是纯音乐，开头可以单独输出：[Instrumental]
- 如果原始描述明显是器乐主题推进，也允许：
  - [Main Theme]
  - [Variation]
  - [Solo Section]
- 每个段落下面：
  - 乐器/编曲/演奏/动态描述，用英文方括号包裹，每行一条
  - 哼唱、拟声、ad-lib、和声感受，用圆括号包裹
  - 歌词只有在原始描述里明确给出、或能稳定整理时才写；没有就不要编造
- 如果原始描述里没有足够信息，不要硬凑满所有段落
- 听不出来或描述里没有的信息，不要补充

【整理原则】
- 普通描述里偏散的风格、乐器、人声、情绪、能量变化，要重新组织成更清楚的段落化标注
- 优先保留原始描述里明确提到的乐器、人声、唱法、结构变化
- 不要把情绪词硬写成乐理细节
- 不要发明不存在的歌词

【风格要求】
- section tag 使用英文
- 乐器与编曲提示优先用简洁英文短语
- 歌词保留原语言
- 一行一个信息点，不要写成长段落

【输出示意】
[Intro]
[clean electric guitar arpeggio]
(humming)

[Verse 1]
[male vocals, gentle delivery]
这里是歌词
[strings enter softly]

【原始音频描述】
`;

const ASR_MODEL = 'qwen3-asr-flash';
const ASR_FILETRANS_MODEL = 'qwen3-asr-flash-filetrans';
const FUN_ASR_MODEL = 'fun-asr';
const ASR_PRICE_PER_SECOND_RMB = 0.00022;
const LYRIC_STRUCTURE_MODEL = 'qwen3.5-plus';
const LYRIC_EXPLANATION_MODEL = 'qwen3.5-flash';
/*
Gemini browser path is disabled for now.
Reason: local/network path to Google APIs is not stable enough for this app's main flow.
Keep the old implementation commented as a fallback reference.
const GEMINI_AUDIO_MODEL = 'gemini-2.5-flash';
const GEMINI_PROXY_URL = process.env.GEMINI_PROXY_URL || 'http://127.0.0.1:7897';
*/
const CAPTIONER_MODEL = 'qwen3-omni-30b-a3b-captioner';
/*
const GEMINI_TRANSCRIBE_PROMPT = `请只做音频转写。

要求：
- 如果音频里有人声、歌词、口播，请尽量完整转写
- 如果是纯音乐、静音、无法识别，请返回空字符串
- 不要解释，不要总结，不要补充说明
- 只输出转写正文`;
*/

/* --- 旧函数（暂时注释，保留备用）---

async function optimizeDescription(apiKey, audioDescription, structuredTags) { ... }
async function extractTags(apiKey, audioDescription) { ... }

--- 结束注释 */

const COMBINED_PROMPT_OUTPUT_RULES = `请把结果整理成一个 JSON 对象，并且只输出这个 JSON：
{
  "colloquial_intro": "给用户看的中文摘要",
  "geti_prompt": {
    "en": "英文 GETI 提示词",
    "zh": "中文 GETI 提示词"
  }
}

硬性要求：
- 只输出 JSON，不要 markdown 代码块，不要补充解释
- colloquial_intro 必须是中文，用 2-4 句把这段音频的风格、情绪、核心乐器/人声和整体走向讲清楚
- colloquial_intro 只做摘要和必要翻译，不要写成散文，不要编造歌词、故事或具体品牌/歌手信息
- geti_prompt.en 和 geti_prompt.zh 都必须是单行字符串
- GETI 英文必须按逗号分隔，并尽量遵循 G + E + T + I + Tempo 顺序
- GETI 中文需要和英文语义对齐，保持单行
- 只使用描述中明确提及或可严格推断的信息；无法确认就留空字符串，不要编造`;

const GETI_V2_OUTPUT_RULES = `请把结果整理成一个 JSON 对象，并且只输出这个 JSON：
{
  "geti_v2": {
    "compact_en": "短标签版英文 style prompt",
    "compact_zh": "短标签版中文说明",
    "style_detailed_zh": "给用户阅读的中文风格提示，语义要和英文主结果对齐",
    "style_detailed_en": "给 Suno Style of Music 用的一句更完整的英文风格提示",
    "exclude_en": "建议排除的误判风格或元素，英文逗号分隔；如果没有就留空字符串",
    "control_meta": {
      "genre": ["核心流派 / 子流派"],
      "mood_energy": ["情绪与能量"],
      "vocals": ["人声类型 / 唱法"],
      "instruments": ["关键乐器"],
      "texture": ["制作质感 / 音色"],
      "groove_tempo": ["律动 / 节奏 / BPM感受"],
      "structure": ["段落或能量走势"]
    }
  }
}

硬性要求：
- 只输出 JSON，不要 markdown 代码块，不要补充解释
- 所有字符串都必须是单行
- compact_en 保持 GETI 风格，逗号分隔，尽量按 Genre / Mood / Texture / Intent / Tempo 顺序
- style_detailed_zh 和 style_detailed_en 必须语义对齐；中文用于帮助用户理解，不要写成散文
- style_detailed_en 是主输出，优先服务 Suno 的 Style of Music：更像一条自然、具体、可控的风格指令，不要写歌词、故事、主题内容
- style_detailed_en 必须控制在 ${GETI_V2_STYLE_MAX_CHARS} 个字符以内
- style_detailed_en 优先包含：流派、能量、关键乐器、人声类型、制作质感、律动和能量走势
- 如果证据里已经出现明确语言 / 方言 / 地区属性，最终结果必须保留这类锚点，不能替换成更宽泛的流行词
- exclude_en 只写高概率会跑偏的错误方向，例如不需要的乐器、人声或风格；没把握就留空
- control_meta 全部用英文短词或短语，数组里不要放空值
- 不要提具体歌手、乐队、品牌名或版权作品名
- 只使用描述中明确提及或可合理推出的信息；核心信息必须高置信，不确定内容宁可不写`;

const COMBINED_PROMPT_FLASH = `你将收到一段由 Omni 音频模型生成的音频描述。这个输入通常偏中文或中英混合，信息相对结构化。

请完成两件事：
1. 生成一段给用户阅读的中文摘要
2. 生成 Suno / GETI 风格的中英双语提示词。

【GETI 提示词要求】
- 严格遵循 GETI 法则：G(流派) + E(情绪/能量) + T(质感/乐器) + I(意图/结构/风格/速度)
- 英文示例：Pop, Synth-pop, Upbeat, Synth, Electric guitar, Polished, Catchy melody, Female vocals, Mid-tempo
- 中文示例：流行·合成器流行，明亮上扬，合成器+电吉他，精致顺滑，旋律抓耳，女声，流行制作感，中速

${COMBINED_PROMPT_OUTPUT_RULES}

【音频描述】
`;

const COMBINED_PROMPT_CAPTIONER = `你将收到一段由 Qwen3-Omni-Captioner 生成的音频描述。这个输入经常是英文或英文为主，句子更自由、更像自然描述。

请先在内部完成信息归纳和必要翻译，但不要输出推理过程，只输出最终 JSON。

任务目标：
基于同一份描述同时输出：
1. 一段给用户看的中文摘要
2. 中英双语 GETI 提示词。

特别要求：
- 即使输入主要是英文，也必须同时输出 geti_prompt.en 和 geti_prompt.zh
- 不要照抄输入原文做松散总结，要先提炼出风格、情绪、乐器、人声、结构、速度这些关键信息
- 如果原始描述里有英文乐器名、唱法、人声类型，可以保留在英文 GETI 中；中文 GETI 需要明确翻译或归类

【GETI 提示词要求】
- 严格遵循 GETI 法则：G(流派) + E(情绪/能量) + T(质感/乐器) + I(意图/结构/风格/速度)
- 英文示例：Ambient Pop, Dream-pop, Warm, Airy, Soft synth, Reverb guitar, Lush, Female vocals, Slow tempo
- 中文示例：氛围流行·梦幻流行，温暖轻盈，软合成器+混响吉他，丰润漂浮，女声，慢速

${COMBINED_PROMPT_OUTPUT_RULES}

【音频描述】
`;

function buildCombinedPrompt(sourceModel = '') {
  return COMBINED_PROMPT_CAPTIONER;
}

function buildGetiV2Prompt(sourceModel = '', context = {}) {
  const modelLabel = 'Qwen3-Omni-Captioner';
  const promptContext = buildGetiV2PromptContext({
    ...context,
    sourceModel: modelLabel
  });

  return `你将收到同一首歌的多源证据。主要来源是 ${modelLabel} 的原始音频理解，另外还会给出 ASR、人声线索、标签C，以及当前可用的结构 / 节奏信息。

你的任务只有一件事：生成一套更适合 Suno Style of Music 的 GETI_V2 结果，目标是尽量还原原曲的风格控制信息，而不是写成一段“好看但漂移”的乐评。

优先级：
1. 先保真：语言 / 方言 / 地区属性、歌曲或配乐属性、人声类型、核心乐器、tempo 感受，只要证据明确就必须保留
2. 再可控：style_detailed_en 必须像可执行的音乐风格指令，尽量使用具体音乐控制词
3. 最后才是完整：只有证据明确时，才补结构、段落或能量走势

硬性禁止：
- 不要把更具体的语言 / 方言泛化成更宽泛的流行词
- 例如：Taiwanese Hokkien 不能改写成 Mandopop / Mandarin pop / Chinese pop；Cantonese 不能改写成 Mandopop
- 不要写乐评腔或空泛审美词，如 culturally grounded、emotionally charged、captivating、beautiful；除非证据本身明确出现并且对控制真的有帮助
- 不要虚构 bridge / breakdown / drop / final sparse vocal breakdown 等结构，除非下面证据明确提到
- 不要写歌词内容、主题、故事、歌手名、歌名或品牌名

写法要求：
- compact_en 保持短标签版，逗号分隔
- compact_zh 是 compact_en 的中文对照，保持单行
- style_detailed_zh 与 style_detailed_en 语义对齐，但不要写成散文
- style_detailed_en 是主输出：单行、控制在 ${GETI_V2_STYLE_MAX_CHARS} 个字符以内，适合直接粘到 Suno 的 Style of Music
- style_detailed_en 以正向风格控制为主；如果确实存在高概率跑偏方向，再放到 exclude_en，没有把握就留空

【本地硬锚点】
${promptContext.anchorSummaryText}
这些锚点只要有值，就必须保留，不得被更宽泛词替换。

${GETI_V2_OUTPUT_RULES}

${promptContext.promptInput}

只输出 JSON。`;
}

function buildGetiV2RepairPrompt(sourceModel = '', context = {}, draftPrompt = {}, validation = { errors: [] }) {
  const modelLabel = 'Qwen3-Omni-Captioner';
  const promptContext = buildGetiV2PromptContext({
    ...context,
    sourceModel: modelLabel
  });

  return `你将收到一份 GETI_V2 JSON 草稿，但它违反了硬锚点或结构约束。请做“最小必要修正”，不要重写得更长，也不要改掉已经正确的具体信息。

必须修正的问题：
${(validation.errors || []).map(item => `- ${item}`).join('\n')}

修正规则：
- 只修正漂移、泛化或无证据结构词
- 保留 compact_en / compact_zh 的短标签风格
- style_detailed_zh 和 style_detailed_en 继续语义对齐
- style_detailed_en 继续保持单行，并控制在 ${GETI_V2_STYLE_MAX_CHARS} 个字符以内
- 不要新增无证据的结构、主题或空泛审美词

【本地硬锚点】
${promptContext.anchorSummaryText}

${GETI_V2_OUTPUT_RULES}

${promptContext.promptInput}

【当前草稿 JSON】
${JSON.stringify({ geti_v2: normalizeGetiPromptV2(draftPrompt || {}) }, null, 2)}

只输出修正后的 JSON。`;
}

async function generateGetiPromptOnly(apiKey, audioDescription, options = {}) {
  const prompt = buildCombinedPrompt(options.sourceModel || '');
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.3,
    messages: [{ role: 'user', content: prompt + audioDescription }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'GETI generation failed');
  }

  const parsed = parseCombinedAnalysisText(data.choices?.[0]?.message?.content || '');
  return {
    optimizedDescription: parsed.optimizedDescription || '',
    getiPrompt: parsed.getiPrompt || { zh: '', en: '' },
    usage: data.usage || null,
    meta: parsed.meta || null
  };
}

async function generateGetiPromptV2Only(apiKey, context = {}, options = {}) {
  const prompt = buildGetiV2Prompt(options.sourceModel || '', context);
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.15,
    messages: [{ role: 'user', content: prompt }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'GETI_V2 generation failed');
  }

  let getiPromptV2 = parseGetiV2Json(data.choices?.[0]?.message?.content || '');
  let totalUsage = data.usage || null;

  const promptContext = buildGetiV2PromptContext({
    ...context,
    sourceModel: CAPTIONER_MODEL
  });
  const validation = validateGetiV2Output(getiPromptV2, promptContext.hardAnchors);

  if (!validation.ok) {
    const repairPrompt = buildGetiV2RepairPrompt(options.sourceModel || '', context, getiPromptV2, validation);
    const repairResponse = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen-plus',
        temperature: 0.05,
        messages: [{ role: 'user', content: repairPrompt }]
      })
    });

    const repairData = await repairResponse.json();
    if (!repairData.error && repairResponse.ok) {
      getiPromptV2 = parseGetiV2Json(repairData.choices?.[0]?.message?.content || '');
      totalUsage = mergeTokenUsage(totalUsage, repairData.usage || null);
    }
  }

  return {
    getiPromptV2,
    usage: totalUsage
  };
}

async function analyzeAndGenerate(apiKey, audioDescription, options = {}) {
  const prompt = buildCombinedPrompt(options.sourceModel || '');
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.3,
    messages: [{ role: 'user', content: prompt + audioDescription }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Analysis failed');
  }
  return { text: data.choices?.[0]?.message?.content || '', usage: data.usage || null };
}

async function extractStructuredTags(apiKey, audioDescription) {
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.1,
    messages: [{ role: 'user', content: TAG_EXTRACTION_PROMPT + audioDescription }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Analysis failed');
  }
  return { text: data.choices?.[0]?.message?.content || '', usage: data.usage || null };
}

async function extractStructuredTagsV2(apiKey, audioDescription) {
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.2,
    messages: [{ role: 'user', content: TAG_EXTRACTION_PROMPT_V2 + audioDescription }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Analysis failed');
  }
  return { text: data.choices?.[0]?.message?.content || '', usage: data.usage || null };
}

function buildPrimaryTypeDecisionPrompt({ audioDescription = '', asrTranscript = '', filename = '', heuristicDecision = null }) {
  const normalizedFilename = String(filename || '').trim();
  const normalizedHeuristicDecision = normalizePrimaryTypeDecision(heuristicDecision);
  const heuristicBlock = normalizedHeuristicDecision
    ? [
        '【本地规则参考（仅作辅助，不是最终答案）】',
        `- 倾向分类：${normalizedHeuristicDecision.primaryType}`,
        `- 规则置信度：${normalizedHeuristicDecision.confidence}`,
        normalizedHeuristicDecision.reason ? `- 规则原因：${normalizedHeuristicDecision.reason}` : '',
        normalizedHeuristicDecision.evidence?.length ? `- 规则证据：${normalizedHeuristicDecision.evidence.join('、')}` : ''
      ].filter(Boolean).join('\n')
    : '';

  return [
    '你将收到一段音频描述、可选的 ASR 转写，以及可选的文件名。',
    '你的任务只有一个：判断一级分类是“歌曲”还是“配乐”。',
    '',
    '【判定定义】',
    '- 歌曲：更像一个完整的音乐作品被聆听、表演或发行，通常围绕风格、演唱、舞曲属性、单曲表达来理解；纯器乐也可能是歌曲。',
    '- 配乐：更偏功能型、叙事型、场景型、主题型音乐，用于影视、游戏、纪录片、广告、短视频、旁白、冥想、背景等；纯器乐也可能是配乐。',
    '',
    '【高优先级规则】',
    '- 只要 ASR 已识别出稳定歌词文本，就必须优先判成歌曲，不能继续判成配乐。',
    '- 不能因为“无人声”就默认判成歌曲。',
    '- 只要功能/场景/主题导向明显，就应优先判成配乐。',
    '- 如果描述更像舞曲单曲、风格作品、艺人表演内容，则更倾向歌曲。',
    '- 边界器乐要优先看“它是给谁用、在哪用、起什么作用”，而不是只看有没有歌词。',
    '',
    '【输出要求】',
    '- 只输出一个 JSON 对象，不要加代码块，不要加解释。',
    '- JSON 结构必须是：{"primaryType":"歌曲|配乐|unknown","confidence":0,"reason":"string","evidence":["string"]}',
    '',
    normalizedFilename ? `【文件名】\n${normalizedFilename}` : '',
    heuristicBlock,
    '【音频描述】',
    normalizeMultilineText(audioDescription, 2400) || '无',
    '',
    '【ASR 转写】',
    normalizeMultilineText(asrTranscript, 1200) || '无'
  ].filter(Boolean).join('\n');
}

async function decidePrimaryType(apiKey, audioDescription, asrTranscript = '', options = {}) {
  const heuristicDecision = inferPrimaryTypeHeuristically(audioDescription, asrTranscript);
  const prompt = buildPrimaryTypeDecisionPrompt({
    audioDescription,
    asrTranscript,
    filename: options.filename || '',
    heuristicDecision
  });

  try {
    const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: PRIMARY_TYPE_DECISION_MODEL,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    const data = await response.json();
    if (data.error || !response.ok) {
      throw new Error(data.error?.message || 'Primary type classification failed');
    }

    const text = data.choices?.[0]?.message?.content || '';
    const parsed = parseJsonObjectSafe(extractJsonObject(text));
    const modelDecision = normalizePrimaryTypeDecision({
      ...parsed,
      source: 'model',
      version: TAG_C_PIPELINE_VERSION
    });

    return {
      decision: mergePrimaryTypeDecision(modelDecision, heuristicDecision),
      usage: data.usage || null
    };
  } catch (error) {
    return {
      decision: mergePrimaryTypeDecision(null, heuristicDecision),
      usage: null,
      error
    };
  }
}

async function generateTagCResult(apiKey, audioDescription, asrTranscript = '', options = {}) {
  let optimizedDescription = normalizeParagraphText(options.optimizedDescription || '');
  let usageSummary = null;

  if (!optimizedDescription) {
    try {
      const summaryResult = await generateGetiPromptOnly(apiKey, audioDescription, {
        sourceModel: options.sourceModel || ''
      });
      optimizedDescription = normalizeParagraphText(summaryResult.optimizedDescription || '');
      usageSummary = summaryResult.usage || null;
    } catch (error) {
      console.error('TagC summary generation failed:', error.message || error);
    }
  }

  const decisionResult = await decidePrimaryType(apiKey, audioDescription, asrTranscript, {
    filename: options.filename || ''
  });
  const tagResult = await extractStructuredTagsV3(apiKey, audioDescription, {
    primaryTypeDecision: decisionResult.decision,
    optimizedDescription,
    asrTranscript
  });
  const parsed = splitTagOutput(tagResult.text);
  const normalized = normalizeStructuredTagPayloadV3(parsed.structuredTags || '', parsed.readableVersion || '');

  return {
    primaryTypeDecision: normalizePrimaryTypeDecision(decisionResult.decision),
    optimizedDescription,
    structuredTagsV3: normalized.structuredTags || '',
    readableVersionV3: normalized.readableVersion || '',
    usageSummary,
    usagePrimaryTypeDecision: decisionResult.usage || null,
    usageTagsV3: tagResult.usage || null
  };
}

function buildTagExtractionPromptV3(audioDescription, primaryTypeDecision = null, context = {}) {
  const normalizedDecision = normalizePrimaryTypeDecision(primaryTypeDecision);
  const normalizedSummary = normalizeMultilineText(context.optimizedDescription || '', 1200);
  const normalizedAsr = normalizeMultilineText(context.asrTranscript || '', 1200);
  const decisionBlock = normalizedDecision
    ? [
        '【一级分类预判（必须遵守）】',
        `- 已判定：${normalizedDecision.primaryType}`,
        `- 置信度：${Math.max(normalizedDecision.confidence, TAG_C_CONF_THRESHOLD).toFixed(2)}`,
        normalizedDecision.reason ? `- 理由：${normalizedDecision.reason}` : '',
        normalizedDecision.evidence?.length ? `- 证据：${normalizedDecision.evidence.join('、')}` : '',
        `- 你的输出里，“一级分类.类型”必须填写为“${normalizedDecision.primaryType}”。`,
        `- 对应的“二级分类.分类维度”必须填写为“${normalizedDecision.primaryType === '歌曲' ? '风格' : '使用场景'}”。`,
        '- 不要重新改判一级分类，只补全其余标签。'
      ].filter(Boolean).join('\n')
    : '';

  return [
    TAG_EXTRACTION_PROMPT_V3,
    '【补充证据使用规则】',
    '- 你会同时收到 3 份材料：原始音频理解、中文摘要、ASR 转写。',
    '- 中文摘要是对原始音频理解的压缩归纳，优先帮助你抓主线；更细的风格、乐器、结构线索，要回到原始音频理解核实。',
    '- 人声、歌词、语言相关判断优先参考 ASR；如果 ASR 没有稳定歌词，不要只因零散拟声词就强行判成歌曲。',
    '- 原始音频理解与中文摘要如果有轻微措辞差异，以原始音频理解里的明确细节为准；如果 ASR 与前两者冲突，歌词/人声线索以 ASR 为准。',
    decisionBlock,
    normalizedSummary ? `【中文摘要】\n${normalizedSummary}` : '',
    `【原始音频理解】\n${normalizeMultilineText(audioDescription, 3200)}`,
    normalizedAsr ? `【ASR 转写】\n${normalizedAsr}` : ''
  ].filter(Boolean).join('\n');
}

function applyPrimaryTypeDecisionToStructuredTagsV3(structuredTagsStr, primaryTypeDecision) {
  const normalizedDecision = normalizePrimaryTypeDecision(primaryTypeDecision);
  if (!normalizedDecision || !structuredTagsStr) {
    return {
      structuredTags: structuredTagsStr || '',
      readableVersion: ''
    };
  }

  try {
    const normalizedPayload = normalizeStructuredTagPayloadV3(structuredTagsStr);
    let str = normalizedPayload.structuredTags.trim();
    if (str.startsWith('```')) str = str.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const data = JSON.parse(str);
    const existingLevel1 = data['一级分类'] && typeof data['一级分类'] === 'object' ? data['一级分类'] : {};
    const existingLevel2 = data['二级分类'] && typeof data['二级分类'] === 'object' ? data['二级分类'] : {};
    const existingLevel3 = data['三级分类'] && typeof data['三级分类'] === 'object' ? data['三级分类'] : {};

    data['一级分类'] = {
      ...existingLevel1,
      '类型': normalizedDecision.primaryType,
      'conf': Math.max(Number(existingLevel1['conf'] || 0), normalizedDecision.confidence || 0, TAG_C_CONF_THRESHOLD),
      '判定依据': normalizedDecision.reason || existingLevel1['判定依据'] || ''
    };

    data['二级分类'] = {
      ...existingLevel2,
      '分类维度': normalizedDecision.primaryType === '歌曲' ? '风格' : '使用场景'
    };

    if (normalizedDecision.primaryType === '歌曲') {
      data['三级分类'] = {
        ...existingLevel3,
        '分类维度': 'unknown',
        '标签': [],
        '父级关系说明': ''
      };
      data['场景关系'] = [];
    } else if (!data['三级分类']) {
      data['三级分类'] = {
        '分类维度': 'unknown',
        '标签': [],
        '说明': '',
        '父级关系说明': ''
      };
    }

    return {
      structuredTags: JSON.stringify(data, null, 2),
      readableVersion: normalizedPayload.readableVersion || ''
    };
  } catch (error) {
    return {
      structuredTags: structuredTagsStr || '',
      readableVersion: ''
    };
  }
}

async function extractStructuredTagsV3(apiKey, audioDescription, options = {}) {
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.15,
    messages: [{
      role: 'user',
      content: buildTagExtractionPromptV3(audioDescription, options.primaryTypeDecision || null, {
        optimizedDescription: options.optimizedDescription || '',
        asrTranscript: options.asrTranscript || ''
      })
    }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Analysis failed');
  }

  const rawText = data.choices?.[0]?.message?.content || '';
  if (!options.primaryTypeDecision) {
    return { text: rawText, usage: data.usage || null };
  }

  const parsed = splitTagOutput(rawText);
  const enforced = applyPrimaryTypeDecisionToStructuredTagsV3(parsed.structuredTags || '', options.primaryTypeDecision);
  return {
    text: `${enforced.structuredTags || parsed.structuredTags || ''}\n-----可读版-----\n${parsed.readableVersion || enforced.readableVersion || ''}`.trim(),
    usage: data.usage || null
  };
}

async function extractExtendedAnnotation(apiKey, audioDescription) {
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.2,
    messages: [{ role: 'user', content: LEGACY_ANNOTATION_FROM_DESCRIPTION_PROMPT + audioDescription }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Analysis failed');
  }
  return { text: data.choices?.[0]?.message?.content || '', usage: data.usage || null };
}

async function generateLyricStructuredDraft(apiKey, rawOmniText, asrTranscript) {
  const prompt = LYRIC_STRUCTURE_PROMPT
    .replace('{{RAW_OMNI}}', rawOmniText || '无')
    .replace('{{ASR_TRANSCRIPT}}', asrTranscript || '无可识别歌词或转写为空');

  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.15,
    messages: [{ role: 'user', content: prompt }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Lyric structure generation failed');
  }
  return { text: data.choices?.[0]?.message?.content || '', usage: data.usage || null };
}

function stripCodeFence(text) {
  let str = (text || '').trim();
  if (str.startsWith('```')) {
    str = str.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  }
  return str.trim();
}

function extractJsonObject(text) {
  const raw = stripCodeFence(text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('JSON object boundaries not found');
  }
  return raw.slice(start, end + 1);
}

function normalizeParagraphText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map(block => block.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function stripKnownLabel(line) {
  return String(line || '')
    .trim()
    .replace(/^[-*•]\s*/, '')
    .replace(/^(?:英文|English|中文|Chinese)(?:提示词)?[：:]\s*/i, '')
    .trim();
}

function parseLegacyGetiSection(getiText) {
  const trimmed = String(getiText || '').trim();
  if (!trimmed) return { en: '', zh: '' };

  const enMatch = trimmed.match(/(?:^|\n)(?:英文|English)(?:提示词)?[：:]\s*(.+)/i);
  const zhMatch = trimmed.match(/(?:^|\n)(?:中文|Chinese)(?:提示词)?[：:]\s*(.+)/i);

  let en = enMatch ? stripKnownLabel(enMatch[1]) : '';
  let zh = zhMatch ? stripKnownLabel(zhMatch[1]) : '';

  if (!en || !zh) {
    const lines = trimmed
      .split('\n')
      .map(stripKnownLabel)
      .filter(Boolean);

    if (!en) {
      en = lines.find(line => /[A-Za-z]/.test(line) && !/[\u4e00-\u9fff]/.test(line)) || '';
    }
    if (!zh) {
      zh = lines.find(line => /[\u4e00-\u9fff]/.test(line)) || '';
    }
  }

  return { en, zh };
}

function parseCombinedJson(text) {
  const parsed = JSON.parse(extractJsonObject(text));
  const nestedGeti = parsed?.geti_prompt && typeof parsed.geti_prompt === 'object'
    ? parsed.geti_prompt
    : {};

  return {
    optimizedDescription: normalizeParagraphText(
      parsed?.colloquial_intro
      || parsed?.optimizedDescription
      || parsed?.optimized_description
      || parsed?.description
      || ''
    ),
    getiPrompt: {
      en: String(
        nestedGeti?.en
        || nestedGeti?.english
        || parsed?.geti_prompt_en
        || parsed?.getiPromptEn
        || ''
      ).trim(),
      zh: String(
        nestedGeti?.zh
        || nestedGeti?.chinese
        || parsed?.geti_prompt_zh
        || parsed?.getiPromptZh
        || ''
      ).trim()
    },
    meta: {
      parseMode: 'json',
      hasDescriptionSection: !!(
        parsed?.colloquial_intro
        || parsed?.optimizedDescription
        || parsed?.optimized_description
        || parsed?.description
      ),
      hasGetiSection: !!(
        parsed?.geti_prompt
        || parsed?.geti_prompt_en
        || parsed?.getiPromptEn
        || parsed?.geti_prompt_zh
        || parsed?.getiPromptZh
      )
    }
  };
}

function parseLegacyCombinedText(text) {
  const descMatch = String(text || '').match(/---口语化介绍---([\s\S]*?)---GETI提示词---/);
  const getiMatch = String(text || '').match(/---GETI提示词---([\s\S]*?)$/);
  const legacyGeti = parseLegacyGetiSection(getiMatch ? getiMatch[1] : '');

  return {
    optimizedDescription: normalizeParagraphText(descMatch ? descMatch[1] : ''),
    getiPrompt: legacyGeti,
    meta: {
      parseMode: 'legacy',
      hasDescriptionSection: !!descMatch,
      hasGetiSection: !!getiMatch
    }
  };
}

function parseCombinedAnalysisText(text) {
  try {
    return parseCombinedJson(text);
  } catch (jsonError) {
    const legacy = parseLegacyCombinedText(text);
    return {
      ...legacy,
      meta: {
        ...legacy.meta,
        jsonError: jsonError.message || String(jsonError)
      }
    };
  }
}

function parseGetiV2Json(text) {
  const parsed = JSON.parse(extractJsonObject(text));
  const nested = parsed?.geti_v2 && typeof parsed.geti_v2 === 'object'
    ? parsed.geti_v2
    : parsed;
  const controlMeta = nested?.control_meta && typeof nested.control_meta === 'object'
    ? nested.control_meta
    : (nested?.controlMeta && typeof nested.controlMeta === 'object' ? nested.controlMeta : {});

  return normalizeGetiPromptV2({
    compactEn: nested?.compact_en || nested?.compactEn || '',
    compactZh: nested?.compact_zh || nested?.compactZh || '',
    styleDetailedZh: nested?.style_detailed_zh || nested?.styleDetailedZh || '',
    styleDetailedEn: nested?.style_detailed_en || nested?.styleDetailedEn || '',
    excludeEn: nested?.exclude_en || nested?.excludeEn || '',
    controlMeta: {
      genre: controlMeta?.genre || [],
      moodEnergy: controlMeta?.mood_energy || controlMeta?.moodEnergy || [],
      vocals: controlMeta?.vocals || [],
      instruments: controlMeta?.instruments || [],
      texture: controlMeta?.texture || [],
      grooveTempo: controlMeta?.groove_tempo || controlMeta?.grooveTempo || [],
      structure: controlMeta?.structure || []
    }
  });
}

function parseLyricStructureJson(text) {
  const raw = stripCodeFence(text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('歌词结构 JSON 缺少对象边界');
  }
  const parsed = JSON.parse(raw.slice(start, end + 1));
  const sections = Array.isArray(parsed?.sections) ? parsed.sections : [];
  return {
    sections: sections.map(section => ({
      type: String(section?.type || 'other').trim(),
      title: String(section?.title || '').trim(),
      meta: {
        mood: String(section?.meta?.mood || '').trim(),
        energy: String(section?.meta?.energy || '').trim(),
        instrument: String(section?.meta?.instrument || '').trim(),
        vocal: String(section?.meta?.vocal || '').trim()
      },
      explanations: {
        header: String(section?.explanations?.header || '').trim(),
        stageDirections: Array.isArray(section?.explanations?.stageDirections)
          ? section.explanations.stageDirections.map(item => String(item || '').trim())
          : [],
        lyrics: Array.isArray(section?.explanations?.lyrics)
          ? section.explanations.lyrics.map(item => String(item || '').trim())
          : []
      },
      stageDirections: Array.isArray(section?.stageDirections)
        ? section.stageDirections.map(item => String(item || '').trim()).filter(Boolean)
        : [],
      lyrics: Array.isArray(section?.lyrics)
        ? section.lyrics.map(item => String(item || '').trim()).filter(Boolean)
        : []
    })).filter(section => section.title || section.stageDirections.length || section.lyrics.length)
  };
}

function normalizeExplanationArray(items, targetLength) {
  const normalized = Array.isArray(items)
    ? items.map(item => String(item || '').trim()).slice(0, targetLength)
    : [];
  while (normalized.length < targetLength) normalized.push('');
  return normalized;
}

function parseStageDirectionExplanationJson(text, itemCount) {
  const parsed = JSON.parse(extractJsonObject(text));
  const explanations = Array.isArray(parsed?.explanations)
    ? parsed.explanations.map(item => String(item || '').trim())
    : [];
  return normalizeExplanationArray(explanations, itemCount);
}

function buildStageDirectionExplanationItems(structureJson) {
  const baseSections = Array.isArray(structureJson?.sections) ? structureJson.sections : [];
  const items = [];

  baseSections.forEach((section, sectionIndex) => {
    const stageDirections = Array.isArray(section?.stageDirections) ? section.stageDirections : [];
    stageDirections.forEach((line, stageIndex) => {
      const text = String(line || '').trim();
      if (!text) return;
      items.push({
        sectionIndex,
        stageIndex,
        sectionTitle: String(section?.title || '').trim(),
        mood: String(section?.meta?.mood || '').trim(),
        energy: String(section?.meta?.energy || '').trim(),
        instrument: String(section?.meta?.instrument || '').trim(),
        vocal: String(section?.meta?.vocal || '').trim(),
        text
      });
    });
  });

  return items;
}

function mergeLyricStageDirectionExplanations(structureJson, explanations) {
  const sections = Array.isArray(structureJson?.sections) ? structureJson.sections : [];
  let explanationIndex = 0;

  return {
    sections: sections.map((section, index) => ({
      ...section,
      explanations: {
        header: String(section?.explanations?.header || '').trim(),
        stageDirections: normalizeExplanationArray(
          (Array.isArray(section?.stageDirections) ? section.stageDirections : []).map(() => explanations[explanationIndex++] || ''),
          Array.isArray(section?.stageDirections) ? section.stageDirections.length : 0
        ),
        lyrics: normalizeExplanationArray(
          section?.explanations?.lyrics,
          Array.isArray(section?.lyrics) ? section.lyrics.length : 0
        )
      }
    }))
  };
}

function renderLyricStructureFromJson(structureJson) {
  const sections = Array.isArray(structureJson?.sections) ? structureJson.sections : [];
  if (!sections.length) return '';

  const blocks = sections.map(section => {
    const metaParts = [];
    if (section.meta?.mood) metaParts.push(`Mood ${section.meta.mood}`);
    if (section.meta?.energy) metaParts.push(`Energy ${section.meta.energy}`);
    if (section.meta?.instrument) metaParts.push(`Instrument ${section.meta.instrument}`);
    if (section.meta?.vocal) metaParts.push(`Vocal ${section.meta.vocal}`);

    const header = `[${section.title}${metaParts.length ? ` - ${metaParts.join(', ')}` : ''}]`;
    const lines = [header];

    (section.stageDirections || []).forEach(line => {
      const text = String(line || '').trim();
      if (!text) return;
      if (/^\[.*\]$/.test(text) || /^\(.*\)$/.test(text) || /^（.*）$/.test(text)) {
        lines.push(text);
      } else {
        lines.push(`[${text}]`);
      }
    });

    (section.lyrics || []).forEach(line => {
      const text = String(line || '').trim();
      if (text) lines.push(text);
    });

    return lines.join('\n');
  });

  return blocks.join('\n\n').trim();
}

async function generateStageDirectionExplanations(apiKey, structureJson) {
  const items = buildStageDirectionExplanationItems(structureJson);
  if (!items.length) {
    return { explanations: [], usage: null };
  }

  const prompt = LYRIC_STAGE_DIRECTION_TRANSLATION_PROMPT
    .replace('{{STAGE_DIRECTION_ITEMS}}', JSON.stringify(items, null, 2));

  const requestBody = {
    model: LYRIC_EXPLANATION_MODEL,
    enable_thinking: false,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Stage direction translation failed');
  }

  return {
    explanations: parseStageDirectionExplanationJson(data.choices?.[0]?.message?.content || '', items.length),
    usage: data.usage || null
  };
}

function lyricStructureHasGeneratedExplanations(structureJson) {
  const sections = Array.isArray(structureJson?.sections) ? structureJson.sections : [];
  return sections.some(section => {
    const stageExplanations = Array.isArray(section?.explanations?.stageDirections) ? section.explanations.stageDirections : [];
    const lyricExplanations = Array.isArray(section?.explanations?.lyrics) ? section.explanations.lyrics : [];
    return stageExplanations.some(item => String(item || '').trim()) || lyricExplanations.some(item => String(item || '').trim());
  });
}

async function enrichLyricStructureWithExplanations(apiKey, structureJson) {
  if (!structureJson?.sections?.length || lyricStructureHasGeneratedExplanations(structureJson)) {
    return { json: structureJson, usage: null };
  }

  const explanationResult = await generateStageDirectionExplanations(apiKey, structureJson);
  return {
    json: mergeLyricStageDirectionExplanations(structureJson, explanationResult.explanations),
    usage: explanationResult.usage || null
  };
}

async function generateLyricStructureJson(apiKey, rawOmniText, asrTranscript, options = {}) {
  const prompt = LYRIC_STRUCTURE_JSON_PROMPT
    .replace('{{RAW_OMNI}}', rawOmniText || '无')
    .replace('{{ASR_TRANSCRIPT}}', asrTranscript || '无可识别歌词或转写为空');

  const requestBody = {
    model: LYRIC_STRUCTURE_MODEL,
    temperature: 0.1,
    messages: [{ role: 'user', content: prompt }]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Lyric structure JSON generation failed');
  }

  const text = data.choices?.[0]?.message?.content || '';
  const structureJson = parseLyricStructureJson(text);
  let enrichedJson = structureJson;
  let mergedUsage = data.usage || null;

  if (options.includeExplanations !== false && structureJson.sections.length) {
    try {
      const explanationResult = await enrichLyricStructureWithExplanations(apiKey, structureJson);
      enrichedJson = explanationResult.json || structureJson;
      mergedUsage = mergeTokenUsage(mergedUsage, explanationResult.usage);
    } catch (error) {
      console.error('stage direction translation error:', error);
    }
  }

  return {
    json: enrichedJson,
    usage: mergedUsage
  };
}

function splitTagOutput(text) {
  const separator = '-----可读版-----';
  const trimmed = (text || '').trim();
  const idx = trimmed.indexOf(separator);

  if (idx === -1) {
    return { structuredTags: trimmed, readableVersion: '' };
  }

  return {
    structuredTags: trimmed.slice(0, idx).trim(),
    readableVersion: trimmed.slice(idx + separator.length).trim()
  };
}

function formatSourceError(source, rawMessage) {
  const message = (rawMessage || '请求失败').trim();

  if (/SUCCESS_WITH_NO_VALID_FRAGMENT/i.test(message)) {
    const hints = {
      'ASR': '这段音频里没有识别到清晰可转写的人声内容。可能是纯音乐、人声太弱，或者歌词被伴奏/混响盖住了。',
      'Qwen3-ASR-Flash-FileTrans': '这段音频里没有识别到清晰可转写的人声内容。可能是纯音乐、人声太弱，或者歌词被伴奏/混响盖住了。',
      'Fun-ASR': '这段音频里没有识别到清晰可转写的人声内容。可能是纯音乐、人声太弱，或者歌词被伴奏/混响盖住了。'
    };
    return `${source} 没听清人声：${hints[source] || '这段音频里没有识别到清晰可转写的人声内容。'} 建议换一段人声更清楚的音频，或直接把它当纯音乐来分析。`;
  }

  if (/audio is too long/i.test(message)) {
    const hints = {
      'Qwen3-Omni-Captioner': '这段音频太长了，已经超过当前模型能处理的时长。',
      'ASR': '这段音频太长了，已经超过当前 ASR 模型能处理的时长。',
      'Qwen3-ASR-Flash-FileTrans': '这段音频太长了，已经超过当前异步 ASR 模型能处理的时长。',
      'Fun-ASR': '这段音频太长了，已经超过当前 Fun-ASR 模型能处理的时长。'
    };
    return `${source} 超时长：${hints[source] || '这段音频太长了。'} 建议先裁短后再试。`;
  }

  if (/timeout|timed out|任务超时/i.test(message)) {
    return `${source} 处理超时：这次等待太久，没有顺利返回结果。建议稍后重试一次，或换更短一点的音频。`;
  }

  if (/API request failed|任务查询失败|任务失败/i.test(message)) {
    return `${source} 暂时没跑通：这次模型调用没有顺利返回结果。你可以稍后再试一次。`;
  }

  return `${source} 失败：${message}`;
}

function inferPublicBaseUrl(req) {
  const configured = (process.env.PUBLIC_BASE_URL || '').trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }

  const forwardedProto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  if (!host) return '';
  return `${proto}://${host}`.replace(/\/$/, '');
}

function isPubliclyReachableBaseUrl(baseUrl) {
  if (!baseUrl) return false;
  try {
    const { hostname } = new URL(baseUrl);
    if (!hostname) return false;
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return false;
    if (/^10\./.test(hostname)) return false;
    if (/^192\.168\./.test(hostname)) return false;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function registerTempPublicAudio(filePath, mimeType, originalName, baseUrl) {
  const token = crypto.randomUUID();
  const expiresAt = Date.now() + TEMP_AUDIO_TTL_MS;
  tempPublicAudioStore.set(token, {
    filePath,
    mimeType,
    originalName,
    expiresAt
  });

  return {
    token,
    url: `${baseUrl}${TEMP_AUDIO_ROUTE_PREFIX}/${token}`
  };
}

function releaseTempPublicAudio(token) {
  if (token) tempPublicAudioStore.delete(token);
}

function nowIso() {
  return new Date().toISOString();
}

function createRequestLogger(scope, metadata = {}) {
  const requestId = crypto.randomUUID().slice(0, 8);
  const startedAt = Date.now();

  function emit(level, event, extra = {}) {
    const payload = {
      ts: nowIso(),
      level,
      scope,
      requestId,
      event,
      elapsedMs: Date.now() - startedAt,
      ...metadata,
      ...extra
    };
    console.log(JSON.stringify(payload));
    writeRequestLog(scope, requestId, payload);
  }

  return {
    requestId,
    startedAt,
    info(event, extra = {}) {
      emit('info', event, extra);
    },
    error(event, extra = {}) {
      emit('error', event, extra);
    }
  };
}

async function runTimedTask(logger, label, fn, extra = {}) {
  const startedAt = Date.now();
  logger?.info(`${label}_start`, extra);
  try {
    const result = await fn();
    logger?.info(`${label}_done`, { ...extra, durationMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    logger?.error(`${label}_error`, {
      ...extra,
      durationMs: Date.now() - startedAt,
      message: error?.message || String(error)
    });
    throw error;
  }
}

// Helper: 调用 qwen-omni（支持任意 text prompt）
async function callOmni(apiKey, base64Audio, mimeType, audioFormat, model, promptText) {
  const content = [
    { type: 'input_audio', input_audio: { data: `data:${mimeType};base64,${base64Audio}`, format: audioFormat } }
  ];
  if (promptText && promptText.trim()) {
    content.push({ type: 'text', text: promptText });
  }
  const requestBody = {
    model,
    messages: [{ role: 'user', content }],
    modalities: ['text'],
    temperature: 0.01,
    stream: true,
    stream_options: { include_usage: true }
  };
  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error?.message || errorData.message || 'Omni API request failed');
  }
  const responseText = await response.text();
  let text = '';
  let usage = null;
  for (const line of responseText.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    try {
      const chunk = JSON.parse(line.slice(6));
      if (chunk.choices?.[0]?.delta?.content) text += chunk.choices[0].delta.content;
      if (chunk.usage) usage = chunk.usage;
    } catch (e) {}
  }
  return { text: text || 'No response', usage };
}

async function callCaptioner(apiKey, base64Audio, mimeType) {
  const requestBody = {
    model: CAPTIONER_MODEL,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'input_audio',
          input_audio: { data: `data:${mimeType};base64,${base64Audio}` }
        }
      ]
    }],
    modalities: ['text'],
    temperature: 0.01,
    stream: false
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || data.message || 'Captioner API request failed');
  }

  const message = data.choices?.[0]?.message || {};
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => part?.text || '').join('\n')
      : '';

  return {
    text: (content || '').trim(),
    usage: data.usage || null
  };
}

async function callSyncAsr(apiKey, base64Audio, mimeType) {
  const requestBody = {
    model: ASR_MODEL,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'input_audio',
          input_audio: { data: `data:${mimeType};base64,${base64Audio}` }
        }
      ]
    }],
    stream: false
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (data.error || !response.ok) {
    throw new Error(data.error?.message || data.message || 'ASR API request failed');
  }

  const message = data.choices?.[0]?.message || {};
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => part?.text || '').join('\n')
      : '';

  return {
    text: content || '',
    usage: data.usage || null,
    annotations: message.annotations || []
  };
}

async function pollDashScopeTask(apiKey, taskId, sourceName, timeoutMs = 480000, method = 'GET') {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const response = await fetch(`https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable'
      },
      body: method === 'POST' ? '{}' : undefined
    });

    const data = await response.json().catch(() => ({}));
    if (data.code || !response.ok) {
      throw new Error(data.message || `${sourceName} 任务查询失败`);
    }

    const status = data.output?.task_status || data.task_status || '';
    if (status === 'SUCCEEDED') {
      return data;
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new Error(data.output?.message || data.message || `${sourceName} 任务失败`);
    }

    await new Promise(resolve => setTimeout(resolve, 1500));
  }

  throw new Error(`${sourceName} 任务超时`);
}

function buildFunAsrAnnotations(transcriptionData) {
  const transcriptItems = Array.isArray(transcriptionData?.transcripts)
    ? transcriptionData.transcripts
    : Array.isArray(transcriptionData?.results)
      ? transcriptionData.results.flatMap(item => item?.transcripts || [])
      : [];
  const sentenceLike = []
    .concat(transcriptionData?.sentences || [])
    .concat(transcriptionData?.sentence_info || [])
    .concat(transcriptItems.flatMap(item => item?.sentences || []));

  return sentenceLike.map((item, index) => ({
    index,
    text: item?.text || '',
    begin_time: item?.begin_time ?? item?.start_time ?? item?.start ?? null,
    end_time: item?.end_time ?? item?.end ?? null,
    words: item?.words || item?.word_info || []
  })).filter(item => item.text);
}

function extractFunAsrText(transcriptionData) {
  const transcriptItems = Array.isArray(transcriptionData?.transcripts)
    ? transcriptionData.transcripts
    : Array.isArray(transcriptionData?.results)
      ? transcriptionData.results.flatMap(item => item?.transcripts || [])
      : [];
  if (transcriptItems.length) {
    const joined = transcriptItems
      .map(item => item?.transcript || item?.text || '')
      .filter(Boolean)
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  if (typeof transcriptionData?.transcription === 'string' && transcriptionData.transcription.trim()) {
    return transcriptionData.transcription.trim();
  }
  if (typeof transcriptionData?.text === 'string' && transcriptionData.text.trim()) {
    return transcriptionData.text.trim();
  }
  if (Array.isArray(transcriptionData?.results)) {
    const joined = transcriptionData.results
      .map(item => item?.transcription || item?.text || '')
      .filter(Boolean)
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  const annotations = buildFunAsrAnnotations(transcriptionData);
  if (annotations.length) {
    return annotations.map(item => item.text).join('\n').trim();
  }
  return '';
}

async function callQwenFileTransAsr(apiKey, fileUrl) {
  const requestBody = {
    model: ASR_FILETRANS_MODEL,
    input: {
      file_url: fileUrl
    },
    parameters: {
      language_hints: ['zh', 'en'],
      enable_words: true
    }
  };

  const submitResponse = await fetch('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable'
    },
    body: JSON.stringify(requestBody)
  });

  const submitData = await submitResponse.json().catch(() => ({}));
  if (submitData.code || !submitResponse.ok) {
    throw new Error(submitData.message || 'Qwen FileTrans ASR 提交失败');
  }

  const taskId = submitData.output?.task_id || submitData.task_id;
  if (!taskId) {
    throw new Error('Qwen FileTrans ASR 未返回 task_id');
  }

  const taskData = await pollDashScopeTask(apiKey, taskId, 'Qwen3-ASR-Flash-FileTrans');
  const transcriptionUrl = taskData.output?.result?.transcription_url || taskData.result?.transcription_url || '';
  if (!transcriptionUrl) {
    throw new Error('Qwen FileTrans ASR 未返回 transcription_url');
  }

  const transcriptionResponse = await fetch(transcriptionUrl);
  if (!transcriptionResponse.ok) {
    throw new Error(`Qwen FileTrans ASR 结果下载失败 (${transcriptionResponse.status})`);
  }
  const transcriptionData = await transcriptionResponse.json().catch(() => ({}));

  const seconds = Number(taskData.usage?.duration ?? taskData.output?.usage?.duration ?? 0);
  return {
    text: extractFunAsrText(transcriptionData),
    usage: seconds > 0 ? { seconds } : null,
    annotations: buildFunAsrAnnotations(transcriptionData),
    provider: ASR_FILETRANS_MODEL
  };
}

async function callFunAsr(apiKey, fileUrl) {
  const requestBody = {
    model: FUN_ASR_MODEL,
    input: {
      file_urls: [fileUrl]
    },
    parameters: {
      language_hints: ['zh', 'en']
    }
  };

  const submitResponse = await fetch('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable'
    },
    body: JSON.stringify(requestBody)
  });

  const submitData = await submitResponse.json().catch(() => ({}));
  if (submitData.code || !submitResponse.ok) {
    throw new Error(submitData.message || 'Fun-ASR 提交失败');
  }

  const taskId = submitData.output?.task_id || submitData.task_id;
  if (!taskId) {
    throw new Error('Fun-ASR 未返回 task_id');
  }

  const taskData = await pollDashScopeTask(apiKey, taskId, 'Fun-ASR', 480000, 'POST');
  const resultItems = Array.isArray(taskData.output?.results) ? taskData.output.results : [];
  const completedItems = resultItems.filter(item => !item?.subtask_status || item.subtask_status === 'SUCCEEDED');
  const candidateItems = completedItems.length ? completedItems : resultItems;
  const transcriptionUrls = candidateItems
    .map(item => item?.transcription_url || '')
    .filter(Boolean);

  const downloadedResults = [];
  for (const url of transcriptionUrls) {
    const transcriptionResponse = await fetch(url);
    if (!transcriptionResponse.ok) {
      throw new Error(`Fun-ASR 结果下载失败 (${transcriptionResponse.status})`);
    }
    const downloaded = await transcriptionResponse.json().catch(() => ({}));
    downloadedResults.push(downloaded);
  }

  const transcriptionData = downloadedResults.length === 1
    ? downloadedResults[0]
    : { results: downloadedResults };

  const seconds = Number(taskData.usage?.duration ?? taskData.output?.usage?.duration ?? 0);
  return {
    text: extractFunAsrText(transcriptionData),
    usage: seconds > 0 ? { seconds } : null,
    annotations: buildFunAsrAnnotations(transcriptionData),
    provider: FUN_ASR_MODEL,
    rawTaskData: taskData,
    rawTranscriptionData: transcriptionData
  };
}

async function callAsr(apiKey, { base64Audio, mimeType, fileUrl }) {
  if (fileUrl) {
    return callQwenFileTransAsr(apiKey, fileUrl);
  }
  const result = await callSyncAsr(apiKey, base64Audio, mimeType);
  return {
    ...result,
    provider: ASR_MODEL
  };
}

/*
function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map(part => part?.text || '').join('\n').trim();
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function postJsonViaCurl(url, payload, { proxyUrl = '', apiKey = '' } = {}) {
  return new Promise((resolve, reject) => {
    const tempPayloadPath = path.join('/tmp', `gemini-payload-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(tempPayloadPath, JSON.stringify(payload), 'utf-8');

    const curlParts = [
      'curl',
      '--silent',
      '--show-error',
      '-X', 'POST',
      '-H', shellEscape('Content-Type: application/json'),
      '-w', shellEscape('\n__STATUS__:%{http_code}'),
      '-H', shellEscape(`x-goog-api-key: ${apiKey}`),
      '--data-binary', `@${shellEscape(tempPayloadPath)}`,
      shellEscape(url)
    ];

    if (proxyUrl) {
      curlParts.splice(1, 0, '--proxy', shellEscape(proxyUrl));
    }

    const child = spawn('/bin/zsh', ['-lc', curlParts.join(' ')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });

    child.on('error', err => reject(err));

    child.on('close', code => {
      fs.existsSync(tempPayloadPath) && fs.unlinkSync(tempPayloadPath);

      if (code !== 0) {
        reject(new Error(stderr.trim() || `curl exited with code ${code}`));
        return;
      }

      const marker = '\n__STATUS__:';
      const idx = stdout.lastIndexOf(marker);
      if (idx === -1) {
        reject(new Error('Gemini proxy response missing status'));
        return;
      }

      const bodyText = stdout.slice(0, idx);
      const status = Number(stdout.slice(idx + marker.length).trim());

      let data;
      try {
        data = JSON.parse(bodyText);
      } catch (e) {
        reject(new Error(`Gemini proxy response is not valid JSON: ${bodyText.slice(0, 300)}`));
        return;
      }

      resolve({ status, data });
    });

    child.stdin.end(JSON.stringify(payload));
  });
}

async function callGeminiAudio(apiKey, base64Audio, mimeType, promptText) {
  const requestBody = {
    contents: [{
      parts: [
        { text: promptText || '' },
        {
          inline_data: {
            mime_type: mimeType,
            data: base64Audio
          }
        }
      ]
    }]
  };

  const { status, data } = await postJsonViaCurl(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_AUDIO_MODEL}:generateContent`,
    requestBody,
    { proxyUrl: GEMINI_PROXY_URL, apiKey }
  );

  if (status < 200 || status >= 300 || data.error) {
    throw new Error(data.error?.message || 'Gemini audio request failed');
  }

  return {
    text: extractGeminiText(data),
    usage: data.usageMetadata || null
  };
}

async function callGeminiTranscript(apiKey, base64Audio, mimeType) {
  return callGeminiAudio(apiKey, base64Audio, mimeType, GEMINI_TRANSCRIBE_PROMPT);
}
*/

const PRICE = {
  omniAudioInput: 15.8 / 1e6,
  omniTextOutput: 12.7 / 1e6,
  plusInput: 0.8 / 1e6,
  plusOutput: 2.0 / 1e6,
};

function roundCost(value) {
  return parseFloat((value || 0).toFixed(4));
}

function mergeTokenUsage(...usages) {
  const validUsages = usages.filter(usage => usage && typeof usage === 'object');
  if (!validUsages.length) return null;

  return validUsages.reduce((acc, usage) => {
    acc.prompt_tokens += Number(usage.prompt_tokens || 0);
    acc.completion_tokens += Number(usage.completion_tokens || 0);
    acc.total_tokens += Number(usage.total_tokens || 0);
    return acc;
  }, {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0
  });
}

function calcPlusTaskCost(usage) {
  if (!usage) return 0;
  return usage.prompt_tokens * PRICE.plusInput + usage.completion_tokens * PRICE.plusOutput;
}

function calcOmniCost(usage) {
  if (!usage) return 0;
  return usage.prompt_tokens * PRICE.omniAudioInput + usage.completion_tokens * PRICE.omniTextOutput;
}

function calcAsrCost(usage) {
  if (!usage?.seconds) return 0;
  return usage.seconds * ASR_PRICE_PER_SECOND_RMB;
}

function buildCostBreakdown({
  usageOmni = null,
  usageAsr = null,
  usageAnnotation = null,
  usageLyricDraft = null,
  usageCombined = null,
  usagePrimaryTypeDecision = null,
  usageTags = null,
  usageTagsV2 = null,
  usageTagsV3 = null
}) {
  const costOmni = calcOmniCost(usageOmni);
  const costAsr = calcAsrCost(usageAsr);
  const costAnnotation = calcPlusTaskCost(usageAnnotation);
  const costLyricDraft = calcPlusTaskCost(usageLyricDraft);
  const costCombined = calcPlusTaskCost(usageCombined);
  const costPrimaryTypeDecision = calcPlusTaskCost(usagePrimaryTypeDecision);
  const costTags = calcPlusTaskCost(usageTags);
  const costTagsV2 = calcPlusTaskCost(usageTagsV2);
  const costTagsV3 = calcPlusTaskCost(usageTagsV3);
  const textTotal = costAnnotation + costLyricDraft + costCombined + costPrimaryTypeDecision + costTags + costTagsV2 + costTagsV3;

  return {
    omni: roundCost(costOmni),
    asr: roundCost(costAsr),
    annotation: roundCost(costAnnotation),
    lyricDraft: roundCost(costLyricDraft),
    geti: roundCost(costCombined),
    primaryTypeDecision: roundCost(costPrimaryTypeDecision),
    tagA: roundCost(costTags),
    tagB: roundCost(costTagsV2),
    tagC: roundCost(costPrimaryTypeDecision + costTagsV3),
    combined: roundCost(costCombined + costPrimaryTypeDecision + costTags + costTagsV2 + costTagsV3),
    textTotal: roundCost(textTotal),
    total: roundCost(costOmni + costAsr + textTotal),
  };
}

async function runPostProcessTasks(apiKey, audioDescription, asrTranscript, options = {}) {
  const includeCombined = !!options.includeCombined;
  const includeTags = !!options.includeTags;
  const includeAnnotation = options.includeAnnotation === true;
  const includeAllTagVariants = options.includeAllTagVariants === true;
  const includeLyric = options.includeLyric !== false;
  const logger = options.logger || null;
  const labelPrefix = options.labelPrefix || 'postprocess';
  const sourceModel = options.sourceModel || '';
  const filename = options.filename || '';
  const onTaskProgress = typeof options.onTaskProgress === 'function' ? options.onTaskProgress : null;
  const lyricIncludeExplanations = options.lyricIncludeExplanations !== false;

  let optimizedDescription = null;
  let getiPrompt = { zh: '', en: '' };
  let usageCombined = null;
  let audioAnnotation = '';
  let usageAnnotation = null;
  let lyricStructuredDraft = '';
  let usageLyricDraft = null;
  let lyricStructureJson = null;
  let primaryTypeDecision = null;
  let usagePrimaryTypeDecision = null;
  let structuredTags = null, readableVersion = '', usageTags = null;
  let structuredTagsV2 = null, readableVersionV2 = '', usageTagsV2 = null;
  let structuredTagsV3 = null, readableVersionV3 = '', usageTagsV3 = null;
  let sharedCombinedContextPromise = null;

  const taskSpecs = [];

  if (includeCombined || includeTags) {
    sharedCombinedContextPromise = runTimedTask(
      logger,
      `${labelPrefix}_combined`,
      () => generateGetiPromptOnly(apiKey, audioDescription, { sourceModel }),
      { sourceModel, labelPrefix }
    );
  }

  if (includeCombined) {
    taskSpecs.push({
      key: 'combined',
      label: '风格提示 结构版（GETI）',
      promise: sharedCombinedContextPromise
    });
  }
  if (includeAnnotation) {
    taskSpecs.push({ key: 'annotation', label: '扩展标注', promise: runTimedTask(logger, `${labelPrefix}_annotation`, () => extractExtendedAnnotation(apiKey, audioDescription)) });
  }
  if (includeLyric) {
    taskSpecs.push({
      key: 'lyricDraft',
      label: '歌词结构',
      promise: runTimedTask(
        logger,
        `${labelPrefix}_lyric_json`,
        () => generateLyricStructureJson(apiKey, audioDescription, asrTranscript, { includeExplanations: lyricIncludeExplanations })
      )
    });
  }

  if (includeTags) {
    if (includeAllTagVariants) {
      taskSpecs.push({ key: 'tagsA', label: '标签 A', promise: runTimedTask(logger, `${labelPrefix}_tags_a`, () => extractStructuredTags(apiKey, audioDescription)) });
      taskSpecs.push({ key: 'tagsB', label: '标签 B', promise: runTimedTask(logger, `${labelPrefix}_tags_b`, () => extractStructuredTagsV2(apiKey, audioDescription)) });
    }
    taskSpecs.push({
      key: 'tagsC',
      label: '标签 C',
      promise: runTimedTask(
        logger,
        `${labelPrefix}_tags_c`,
        async () => {
          let combinedContext = null;
          if (sharedCombinedContextPromise) {
            try {
              combinedContext = await sharedCombinedContextPromise;
            } catch (error) {
              if (includeCombined) throw error;
            }
          }
          return generateTagCResult(apiKey, audioDescription, asrTranscript, {
            filename,
            sourceModel,
            optimizedDescription: combinedContext?.optimizedDescription || ''
          });
        }
      )
    });
  }

  let settledTaskCount = 0;
  const results = await Promise.all(taskSpecs.map(spec =>
    spec.promise
      .then(value => {
        settledTaskCount += 1;
        onTaskProgress?.({
          key: spec.key,
          label: spec.label || spec.key,
          status: 'fulfilled',
          completed: settledTaskCount,
          total: taskSpecs.length
        });
        return { status: 'fulfilled', value };
      })
      .catch(reason => {
        settledTaskCount += 1;
        onTaskProgress?.({
          key: spec.key,
          label: spec.label || spec.key,
          status: 'rejected',
          completed: settledTaskCount,
          total: taskSpecs.length,
          error: reason?.message || String(reason || '')
        });
        return { status: 'rejected', reason };
      })
  ));

  taskSpecs.forEach((spec, index) => {
    const taskResult = results[index];
    if (!taskResult) return;

    if (taskResult.status !== 'fulfilled') {
      if (spec.key === 'combined') {
        logger?.error('geti_generation_failed', {
          sourceModel,
          labelPrefix,
          message: taskResult.reason?.message || String(taskResult.reason || 'unknown error')
        });
      }
      console.error(`${spec.key} error:`, taskResult.reason);
      return;
    }

    if (spec.key === 'combined') {
      usageCombined = taskResult.value.usage || null;
      optimizedDescription = taskResult.value.optimizedDescription || '';
      getiPrompt = taskResult.value.getiPrompt || { zh: '', en: '' };
      const hasEnglish = !!getiPrompt.en;
      const hasChinese = !!getiPrompt.zh;

      const parseMeta = {
        sourceModel,
        labelPrefix,
        parseMode: taskResult.value.meta?.parseMode || 'unknown',
        hasDescriptionSection: !!taskResult.value.meta?.hasDescriptionSection,
        hasGetiSection: !!taskResult.value.meta?.hasGetiSection,
        hasEnglish,
        hasChinese,
        hasOptimizedDescription: !!optimizedDescription,
        jsonError: taskResult.value.meta?.jsonError || '',
        zhChars: getiPrompt.zh.length,
        enChars: getiPrompt.en.length
      };

      if (parseMeta.hasGetiSection && hasEnglish && hasChinese) {
        logger?.info('geti_generation_succeeded', parseMeta);
      } else {
        logger?.error('geti_parse_incomplete', {
          ...parseMeta,
          responsePreview: summarizeTextForLog(JSON.stringify(taskResult.value || {}))
        });
      }
      return;
    }

    if (spec.key === 'annotation') {
      usageAnnotation = taskResult.value.usage;
      audioAnnotation = taskResult.value.text || '';
      return;
    }

    if (spec.key === 'lyricDraft') {
      usageLyricDraft = taskResult.value.usage;
      lyricStructureJson = taskResult.value.json || null;
      lyricStructuredDraft = renderLyricStructureFromJson(lyricStructureJson);
      return;
    }

    if (spec.key === 'tagsA') {
      usageTags = taskResult.value.usage;
      const parsed = splitTagOutput(taskResult.value.text);
      structuredTags = parsed.structuredTags || null;
      readableVersion = parsed.readableVersion || '';
      return;
    }

    if (spec.key === 'tagsB') {
      usageTagsV2 = taskResult.value.usage;
      const parsed = splitTagOutput(taskResult.value.text);
      structuredTagsV2 = parsed.structuredTags || null;
      readableVersionV2 = parsed.readableVersion || '';
      return;
    }

    if (spec.key === 'tagsC') {
      usageTagsV3 = taskResult.value.usageTagsV3 || null;
      usagePrimaryTypeDecision = taskResult.value.usagePrimaryTypeDecision || null;
      if (!usageCombined && taskResult.value.usageSummary) {
        usageCombined = taskResult.value.usageSummary;
      }
      if (!optimizedDescription && taskResult.value.optimizedDescription) {
        optimizedDescription = taskResult.value.optimizedDescription;
      }
      primaryTypeDecision = normalizePrimaryTypeDecision(taskResult.value.primaryTypeDecision);
      structuredTagsV3 = taskResult.value.structuredTagsV3 || null;
      readableVersionV3 = taskResult.value.readableVersionV3 || '';
    }
  });

  if (includeLyric && !lyricStructuredDraft) {
    try {
      const fallback = await runTimedTask(logger, `${labelPrefix}_lyric_fallback`, () => generateLyricStructuredDraft(apiKey, audioDescription, asrTranscript));
      usageLyricDraft = fallback.usage || usageLyricDraft;
      lyricStructuredDraft = (fallback.text || '').trim();
    } catch (e) {
      console.error('lyricDraft fallback error:', e);
    }
  }

  return {
    optimizedDescription,
    getiPrompt,
    audioAnnotation,
    lyricStructuredDraft,
    lyricStructureJson,
    structuredTags,
    readableVersion,
    structuredTagsV2,
    readableVersionV2,
    structuredTagsV3,
    readableVersionV3,
    primaryTypeDecision,
    usage: {
      annotation: usageAnnotation,
      lyricDraft: usageLyricDraft,
      combined: usageCombined,
      primaryTypeDecision: usagePrimaryTypeDecision,
      tags: usageTags,
      tagsV2: usageTagsV2,
      tagsV3: usageTagsV3
    }
  };
}

function pushCostRow(rows, row) {
  const cost = roundCost(Number(row?.cost || 0));
  if (!cost) return;
  rows.push({
    part: row.part || '',
    model: row.model || '',
    cost,
    note: row.note || ''
  });
}

function buildActionCostSummary(rows) {
  return {
    total: roundCost((rows || []).reduce((sum, row) => sum + Number(row?.cost || 0), 0))
  };
}

function getActionOutputKey(action) {
  if (action === 'understand') return 'understand';
  if (action === 'tag') return 'tag';
  if (action === 'geti') return 'geti';
  if (action === 'geti_v2') return 'geti_v2';
  if (action === 'lyric' || action === 'lyric_explain') return 'lyric';
  return action;
}

function buildGeneratedActions(cache) {
  const models = [CAPTIONER_MODEL];
  const hasCompletedAsr = !!(cache?.asr && Object.prototype.hasOwnProperty.call(cache.asr, 'text'));

  const hasOutputForAction = action => models.some(model => {
    const bucket = cache?.models?.[model];
    const output = bucket?.outputs?.[action];
    if (action === 'tag') {
      return hasCurrentTagPipelineVersion(output) && !!(output?.structuredTagsV3 || output?.readableVersionV3);
    }
    if (action === 'lyric') {
      return !!(output?.lyricStructuredDraft || output?.lyricStructureJson);
    }
    if (action === 'geti') {
      return !!(output?.getiPrompt?.zh || output?.getiPrompt?.en);
    }
    if (action === 'geti_v2') {
      return !!(
        output?.getiPromptV2?.compactEn
        || output?.getiPromptV2?.compactZh
        || output?.getiPromptV2?.styleDetailedZh
        || output?.getiPromptV2?.styleDetailedEn
        || output?.getiPromptV2?.excludeEn
      );
    }
    return false;
  });

  return {
    understand: models.some(model => !!cache?.models?.[model]?.raw?.text) && hasCompletedAsr && hasOutputForAction('tag'),
    raw: models.some(model => !!cache?.models?.[model]?.raw?.text),
    tag: hasOutputForAction('tag'),
    lyric: hasOutputForAction('lyric'),
    geti: hasOutputForAction('geti'),
    getiV2: hasOutputForAction('geti_v2')
  };
}

function buildResponseFromCache(cache) {
  const generatedActions = buildGeneratedActions(cache);
  const requestedModel = CAPTIONER_MODEL;
  const primaryBucket = cache?.models?.[CAPTIONER_MODEL] || null;
  const normalizedPrimaryTag = normalizeCachedTagOutput(primaryBucket?.outputs?.tag || null);
  const primaryTag = hasCurrentTagPipelineVersion(normalizedPrimaryTag) ? normalizedPrimaryTag : null;
  const primaryLyric = primaryBucket?.outputs?.lyric || null;
  const primaryGeti = primaryBucket?.outputs?.geti || null;
  const primaryGetiV2 = primaryBucket?.outputs?.geti_v2 || null;

  return {
    requestedModel,
    resultModel: primaryBucket?.raw?.text ? CAPTIONER_MODEL : requestedModel,
    audioDescription: primaryBucket?.raw?.text || '',
    asrTranscript: cache?.asr?.text || '',
    asrCompleted: !!(cache?.asr && Object.prototype.hasOwnProperty.call(cache.asr, 'text')),
    asrAnnotations: cache?.asr?.annotations || [],
    audioAnnotation: '',
    lyricStructuredDraft: primaryLyric?.lyricStructuredDraft || '',
    lyricStructureJson: primaryLyric?.lyricStructureJson || null,
    optimizedDescription: primaryGeti?.optimizedDescription || '',
    structuredTags: primaryTag?.structuredTagsV3 || '',
    readableVersion: primaryTag?.readableVersionV3 || '',
    structuredTagsV2: '',
    readableVersionV2: '',
    structuredTagsV3: primaryTag?.structuredTagsV3 || '',
    readableVersionV3: primaryTag?.readableVersionV3 || '',
    primaryTypeDecision: primaryTag?.primaryTypeDecision || null,
    tagPipelineVersion: primaryTag?.tagPipelineVersion || '',
    getiPrompt: primaryGeti?.getiPrompt || { zh: '', en: '' },
    getiPromptV2: primaryGetiV2?.getiPromptV2 || emptyGetiPromptV2(),
    usage: {
      asrProvider: cache?.asr?.provider || ''
    },
    generatedActions
  };
}

// Check if server has a default API key configured
app.get('/api/check-key', (req, res) => {
  res.json({
    hasKey: !!process.env.DASHSCOPE_API_KEY
  });
});

app.get('/api/analysis-result/:requestId', (req, res) => {
  const requestId = String(req.params.requestId || '').trim();
  if (!requestId) {
    return res.status(400).json({ found: false, error: 'requestId is required' });
  }

  try {
    const result = readAnalysisResult(requestId);
    if (!result) {
      return res.status(404).json({ found: false, requestId });
    }
    return res.json({ found: true, ...result });
  } catch (error) {
    return res.status(500).json({
      found: false,
      requestId,
      error: error?.message || 'Failed to read analysis result'
    });
  }
});

app.post('/api/post-process', async (req, res) => {
  const apiKey = req.headers['x-api-key'] || process.env.DASHSCOPE_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'API Key is required' });
  }

  const audioDescription = (req.body.audioDescription || '').trim();
  const asrTranscript = (req.body.asrTranscript || '').trim();
  const includeTags = req.body.includeTags !== false;

  if (!audioDescription) {
    return res.status(400).json({ error: 'audioDescription is required' });
  }

  try {
    const result = await runPostProcessTasks(apiKey, audioDescription, asrTranscript, {
      includeCombined: false,
      includeTags
    });

    return res.json({
      success: true,
      audioAnnotation: result.audioAnnotation || '',
      lyricStructuredDraft: result.lyricStructuredDraft || '',
      lyricStructureJson: result.lyricStructureJson || null,
      structuredTagsV3: result.structuredTagsV3 || '',
      readableVersionV3: result.readableVersionV3 || '',
      primaryTypeDecision: result.primaryTypeDecision || null,
      tagPipelineVersion: result.primaryTypeDecision ? TAG_C_PIPELINE_VERSION : '',
      usage: result.usage || {}
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Post-process failed' });
  }
});

app.post('/api/asr-debug', upload.single('audio'), async (req, res) => {
  const requestLogger = createRequestLogger('asr-debug', {
    method: req.method,
    path: req.path,
    ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '',
  });

  const apiKey = req.headers['x-api-key'] || process.env.DASHSCOPE_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'API Key is required' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'Audio file is required' });
  }

  const mode = String(req.body.mode || 'auto').trim();
  const filePath = req.file.path;
  const ext = path.extname(req.file.originalname).toLowerCase();
  const mimeTypes = { '.mp3': 'audio/mp3', '.wav': 'audio/wav', '.aac': 'audio/aac', '.amr': 'audio/amr', '.3gp': 'audio/3gpp', '.3gpp': 'audio/3gpp' };
  const mimeType = mimeTypes[ext] || 'audio/mp3';
  const audioFormat = ext.replace('.', '') || 'mp3';
  const publicBaseUrl = inferPublicBaseUrl(req);
  const canUsePublicFileAsr = isPubliclyReachableBaseUrl(publicBaseUrl);
  const requestedProvider = mode === 'fun-asr'
    ? FUN_ASR_MODEL
    : mode === 'filetrans'
      ? ASR_FILETRANS_MODEL
      : mode === 'sync'
        ? ASR_MODEL
        : (canUsePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL);

  if ((mode === 'filetrans' || mode === 'fun-asr') && !canUsePublicFileAsr) {
    fs.existsSync(filePath) && fs.unlinkSync(filePath);
    return res.status(400).json({
      error: `当前环境没有可公开访问的音频 URL，不能强制使用 ${requestedProvider}`,
      requestId: requestLogger.requestId,
      mode,
      publicBaseUrl
    });
  }

  const tempPublicAudio = (requestedProvider === ASR_FILETRANS_MODEL || requestedProvider === FUN_ASR_MODEL)
    ? registerTempPublicAudio(filePath, mimeType, req.file.originalname || path.basename(filePath), publicBaseUrl)
    : null;

  requestLogger.info('debug_request_received', {
    filename: req.file.originalname,
    sizeBytes: req.file.size,
    mode,
    requestedProvider,
    hasPublicAudioUrl: !!tempPublicAudio?.url
  });

  try {
    const fileBuffer = fs.readFileSync(filePath);
    const base64Audio = fileBuffer.toString('base64');
    const startedAt = Date.now();
    const runDebugAsr = () => {
      if (requestedProvider === FUN_ASR_MODEL) {
        return callFunAsr(apiKey, tempPublicAudio?.url || '');
      }
      if (requestedProvider === ASR_FILETRANS_MODEL) {
        return callQwenFileTransAsr(apiKey, tempPublicAudio?.url || '');
      }
      return callSyncAsr(apiKey, base64Audio, mimeType).then(result => ({
        ...result,
        provider: ASR_MODEL
      }));
    };

    const result = await runTimedTask(
      requestLogger,
      'debug_asr',
      runDebugAsr,
      { provider: requestedProvider }
    );

    const transcript = (result.text || '').trim();
    const annotations = Array.isArray(result.annotations) ? result.annotations : [];

    requestLogger.info('debug_asr_result_summary', {
      provider: result.provider || requestedProvider,
      transcriptChars: transcript.length,
      annotationCount: annotations.length
    });

    return res.json({
      success: true,
      requestId: requestLogger.requestId,
      mode,
      requestedProvider,
      providerUsed: result.provider || requestedProvider,
      publicBaseUrl,
      publicAudioUrlUsed: tempPublicAudio?.url || '',
      durationMs: Date.now() - startedAt,
      transcript,
      transcriptChars: transcript.length,
      annotations,
      annotationCount: annotations.length,
      usage: result.usage || null,
      rawTaskData: result.rawTaskData || null,
      rawTranscriptionData: result.rawTranscriptionData || null
    });
  } catch (e) {
    requestLogger.error('debug_asr_failed', {
      provider: requestedProvider,
      message: e.message || 'ASR debug failed'
    });
    return res.status(500).json({
      success: false,
      requestId: requestLogger.requestId,
      mode,
      requestedProvider,
      providerUsed: requestedProvider,
      publicBaseUrl,
      publicAudioUrlUsed: tempPublicAudio?.url || '',
      error: e.message || 'ASR debug failed'
    });
  } finally {
    releaseTempPublicAudio(tempPublicAudio?.token);
    fs.existsSync(filePath) && fs.unlinkSync(filePath);
  }
});

app.post('/api/generate-output', upload.single('audio'), async (req, res) => {
  const startedAt = Date.now();
  const requestLogger = createRequestLogger('generate-output', {
    method: req.method,
    path: req.path,
    ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '',
  });

  const apiKey = req.headers['x-api-key'] || process.env.DASHSCOPE_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'API Key is required' });
  }

  if (!req.file) {
    requestLogger.error('request_missing_file');
    return res.status(400).json({ error: 'Audio file is required' });
  }

  const action = String(req.body.action || '').trim().toLowerCase();
  if (!['understand', 'tag', 'lyric', 'geti', 'geti_v2', 'lyric_explain'].includes(action)) {
    fs.existsSync(req.file.path) && fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'action must be one of: understand, tag, lyric, geti, geti_v2, lyric_explain' });
  }

  const userPrompt = (req.body.prompt || '').trim();
  const requestedBpm = String(req.body.bpm || '').trim();
  const requestedKey = String(req.body.key || '').trim();
  const requestedScale = String(req.body.scale || '').trim();
  const normalPrompt = userPrompt ? `${DEFAULT_OMNI_PROMPT}\n\n【额外要求】\n${userPrompt}` : DEFAULT_OMNI_PROMPT;

  const ext = path.extname(req.file.originalname).toLowerCase();
  const allowedFormats = ['.mp3', '.wav', '.aac', '.amr', '.3gp', '.3gpp'];
  if (!allowedFormats.includes(ext)) {
    fs.existsSync(req.file.path) && fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: `不支持 ${ext.replace('.', '').toUpperCase()} 格式，请上传 MP3、WAV、AAC 或 AMR 文件` });
  }

  const requestedModel = CAPTIONER_MODEL;
  const maxSize = MODEL_SIZE_LIMITS[requestedModel] || DEFAULT_MAX_FILE_SIZE;
  if (req.file.size > maxSize) {
    fs.existsSync(req.file.path) && fs.unlinkSync(req.file.path);
    return res.status(400).json({
      error: `文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，当前模型最大支持 ${(maxSize / 1024 / 1024).toFixed(0)}MB`
    });
  }

  const filePath = req.file.path;
  let tempPublicAudio = null;

  try {
    const fileBuffer = await fs.promises.readFile(filePath);
    const audioHash = createSha1(fileBuffer).slice(0, 20);
    const promptHash = createSha1(normalPrompt).slice(0, 20);
    const cacheKey = `${audioHash}-${promptHash}`;
    const audioFormat = ext.replace('.', '') || 'mp3';
    const mimeTypes = { '.mp3': 'audio/mp3', '.wav': 'audio/wav', '.aac': 'audio/aac', '.amr': 'audio/amr', '.3gp': 'audio/3gpp', '.3gpp': 'audio/3gpp' };
    const mimeType = mimeTypes[ext] || 'audio/mp3';
    const publicBaseUrl = inferPublicBaseUrl(req);
    const canUsePublicFileAsr = isPubliclyReachableBaseUrl(publicBaseUrl);
    const usePublicFileAsr = ANALYZE_ASR_MODE === 'filetrans'
      ? canUsePublicFileAsr
      : ANALYZE_ASR_MODE === 'auto'
        ? canUsePublicFileAsr
        : false;

    let cache = readTaskCache(cacheKey) || createCachedTaskStore({
      cacheKey,
      audioHash,
      promptHash,
      promptText: userPrompt,
      normalPrompt,
      filename: req.file.originalname,
      sizeBytes: req.file.size,
      mimeType,
      audioFormat
    });
    cache.updatedAt = nowIso();

    const actionRows = [];
    const targetModels = [CAPTIONER_MODEL];
    let base64Audio = null;
    const pendingRawPromises = new Map();
    const pendingTagPromises = new Map();
    const pendingGetiPromises = new Map();
    let pendingAsrPromise = null;

    const buildGenerateOutputResponse = () => {
      const payload = buildResponseFromCache(cache);
      const totalElapsedMs = Date.now() - startedAt;
      const costSummary = buildActionCostSummary(actionRows);
      const costMetaNote = actionRows.length
        ? ''
        : '本次直接复用了已缓存结果，没有新增模型调用。';

      return {
        success: true,
        requestId: requestLogger.requestId,
        action,
        cost: costSummary,
        costRows: actionRows,
        costMetaNote,
        totalElapsedMs,
        cacheMeta: {
          cacheKey,
          audioHash,
          promptHash
        },
        ...payload
      };
    };

    const ensureTempPublicAudio = () => {
      if (!usePublicFileAsr) return null;
      if (!tempPublicAudio) {
        tempPublicAudio = registerTempPublicAudio(filePath, mimeType, req.file.originalname || path.basename(filePath), publicBaseUrl);
      }
      return tempPublicAudio;
    };

    const ensureBase64Audio = () => {
      if (base64Audio === null) {
        base64Audio = fileBuffer.toString('base64');
      }
      return base64Audio;
    };

    const ensureRawForModel = async model => {
      const bucket = ensureCachedModelBucket(cache, model);
      if (bucket.raw?.text) return bucket.raw;
      if (pendingRawPromises.has(model)) {
        return pendingRawPromises.get(model);
      }

      const rawPromise = (async () => {
        const audioData = ensureBase64Audio();
        const result = model === CAPTIONER_MODEL
          ? await runTimedTask(requestLogger, 'captioner', () => callCaptioner(apiKey, audioData, mimeType), { model })
          : await runTimedTask(requestLogger, 'omni', () => callOmni(apiKey, audioData, mimeType, audioFormat, model, normalPrompt), { model });

        bucket.raw = {
          text: (result.text || '').trim(),
          usage: result.usage || null
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: '原始文字',
          model,
          cost: calcOmniCost(result.usage || null),
          note: '音频理解'
        });

        return bucket.raw;
      })().finally(() => {
        pendingRawPromises.delete(model);
      });

      pendingRawPromises.set(model, rawPromise);
      return rawPromise;
    };

    const ensureAsrResult = async () => {
      if (cache.asr && Object.prototype.hasOwnProperty.call(cache.asr, 'text')) return cache.asr;
      if (pendingAsrPromise) return pendingAsrPromise;

      pendingAsrPromise = (async () => {
        const tempAudio = ensureTempPublicAudio();
        const result = await runTimedTask(requestLogger, 'asr', () => callAsr(apiKey, {
          base64Audio: tempAudio ? '' : ensureBase64Audio(),
          mimeType,
          fileUrl: tempAudio?.url || ''
        }), { provider: usePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL });

        cache.asr = {
          completed: true,
          text: (result.text || '').trim(),
          annotations: Array.isArray(result.annotations) ? result.annotations : [],
          usage: result.usage || null,
          provider: result.provider || (usePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL)
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: 'ASR 转写',
          model: cache.asr.provider || (usePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL),
          cost: calcAsrCost(cache.asr.usage || null),
          note: '语音转文本'
        });

        return cache.asr;
      })().finally(() => {
        pendingAsrPromise = null;
      });

      return pendingAsrPromise;
    };

    const ensureTagResult = async model => {
      const bucket = ensureCachedModelBucket(cache, model);
      if (bucket.outputs?.tag) {
        const normalizedExisting = normalizeCachedTagOutput(bucket.outputs.tag);
        const hasCurrentPipeline = hasCurrentTagPipelineVersion(normalizedExisting);
        if (
          normalizedExisting.structuredTagsV3 !== (bucket.outputs.tag?.structuredTagsV3 || '')
          || normalizedExisting.readableVersionV3 !== (bucket.outputs.tag?.readableVersionV3 || '')
          || normalizedExisting.tagPipelineVersion !== (bucket.outputs.tag?.tagPipelineVersion || '')
        ) {
          bucket.outputs.tag = normalizedExisting;
          cache.updatedAt = nowIso();
          writeTaskCache(cacheKey, cache);
        }
        if (hasCurrentPipeline) {
          return bucket.outputs.tag;
        }
      }
      if (pendingTagPromises.has(model)) {
        return pendingTagPromises.get(model);
      }

      const tagPromise = (async () => {
        const raw = await ensureRawForModel(model);
        let tagAsrTranscript = '';
        let foundationContext = null;
        try {
          const asr = await ensureAsrResult();
          tagAsrTranscript = asr.text || '';
        } catch (error) {
          requestLogger.warn('tag_generation_asr_unavailable', {
            model,
            message: error?.message || 'ASR unavailable'
          });
        }

        try {
          foundationContext = await ensureGetiResult(model);
        } catch (error) {
          requestLogger.warn('tag_generation_summary_unavailable', {
            model,
            message: error?.message || 'summary unavailable'
          });
        }

        const result = await generateTagCResult(apiKey, raw.text || '', tagAsrTranscript, {
          filename: req.file.originalname || '',
          sourceModel: model,
          optimizedDescription: foundationContext?.optimizedDescription || ''
        });

        bucket.outputs.tag = {
          structuredTagsV3: result.structuredTagsV3 || '',
          readableVersionV3: result.readableVersionV3 || '',
          usageTagsV3: result.usageTagsV3 || null,
          primaryTypeDecision: result.primaryTypeDecision || null,
          tagPipelineVersion: TAG_C_PIPELINE_VERSION
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: '标签C',
          model: 'qwen-plus',
          cost: calcPlusTaskCost(result.usagePrimaryTypeDecision || null) + calcPlusTaskCost(result.usageTagsV3 || null),
          note: '一级分类纠偏 + 文本整理'
        });
        return bucket.outputs.tag;
      })().finally(() => {
        pendingTagPromises.delete(model);
      });

      pendingTagPromises.set(model, tagPromise);
      return tagPromise;
    };

    const ensureGetiResult = async model => {
      const bucket = ensureCachedModelBucket(cache, model);
      const existingOutput = bucket.outputs?.geti || null;
      const hasSummary = !!String(existingOutput?.optimizedDescription || '').trim();
      const hasPrompt = !!(
        String(existingOutput?.getiPrompt?.zh || '').trim()
        || String(existingOutput?.getiPrompt?.en || '').trim()
      );

      if (hasSummary && hasPrompt) {
        return existingOutput;
      }
      if (pendingGetiPromises.has(model)) {
        return pendingGetiPromises.get(model);
      }

      const getiPromise = (async () => {
        const raw = await ensureRawForModel(model);
        const result = await generateGetiPromptOnly(apiKey, raw.text || '', {
          sourceModel: model
        });

        bucket.outputs.geti = {
          optimizedDescription: result.optimizedDescription || '',
          getiPrompt: result.getiPrompt || { zh: '', en: '' },
          usageGeti: result.usage || null
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: '风格提示 结构版（GETI）',
          model: 'qwen-plus',
          cost: calcPlusTaskCost(result.usage || null),
          note: '文本整理'
        });
        return bucket.outputs.geti;
      })().finally(() => {
        pendingGetiPromises.delete(model);
      });

      pendingGetiPromises.set(model, getiPromise);
      return getiPromise;
    };

    const ensureActionOutput = async model => {
      const bucket = ensureCachedModelBucket(cache, model);
      if (action === 'understand') {
        const raw = await ensureRawForModel(model);
        return {
          understood: true,
          audioDescription: raw.text || ''
        };
      }

      const outputKey = getActionOutputKey(action);
      if (action === 'tag') {
        return ensureTagResult(model);
      }
      if (action === 'geti') {
        return ensureGetiResult(model);
      }
      if (action !== 'lyric_explain' && bucket.outputs?.[outputKey]) return bucket.outputs[outputKey];

      const raw = await ensureRawForModel(model);

      if (action === 'geti_v2') {
        const [asr, tag] = await Promise.all([
          ensureAsrResult().catch(error => {
            requestLogger.error('geti_v2_asr_optional_failed', {
              model,
              message: error?.message || 'ASR optional failed'
            });
            return {
              text: '',
              annotations: [],
              usage: null
            };
          }),
          ensureTagResult(model)
        ]);
        const result = await generateGetiPromptV2Only(apiKey, {
          audioDescription: raw.text || '',
          asrTranscript: asr?.text || '',
          structuredTagsV3: tag?.structuredTagsV3 || '',
          readableVersionV3: tag?.readableVersionV3 || '',
          lyricStructureJson: bucket.outputs?.lyric?.lyricStructureJson || null,
          bpm: requestedBpm || '',
          key: requestedKey || '',
          scale: requestedScale || ''
        }, {
          sourceModel: model
        });

        bucket.outputs.geti_v2 = {
          getiPromptV2: result.getiPromptV2 || emptyGetiPromptV2(),
          usageGetiV2: result.usage || null
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: '风格提示 描述版',
          model: 'qwen-plus',
          cost: calcPlusTaskCost(result.usage || null),
          note: 'Suno 风格提示'
        });
        return bucket.outputs.geti_v2;
      }

      if (action === 'lyric_explain') {
        if (!bucket.outputs.lyric) {
          const asr = await ensureAsrResult();
          const quickLyric = await runPostProcessTasks(apiKey, raw.text || '', asr.text || '', {
            includeCombined: false,
            includeTags: false,
            includeAnnotation: false,
            includeAllTagVariants: false,
            includeLyric: true,
            logger: requestLogger,
            labelPrefix: `cache_${model.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_lyric_fast`,
            sourceModel: model,
            lyricIncludeExplanations: false
          });

          bucket.outputs.lyric = {
            lyricStructuredDraft: quickLyric.lyricStructuredDraft || '',
            lyricStructureJson: quickLyric.lyricStructureJson || null,
            usageLyricDraft: quickLyric.usage?.lyricDraft || null,
            usageLyricExplain: null
          };
          cache.updatedAt = nowIso();
          writeTaskCache(cacheKey, cache);

          pushCostRow(actionRows, {
            part: '歌词结构正文',
            model: 'qwen3.5-plus',
            cost: calcPlusTaskCost(quickLyric.usage?.lyricDraft || null),
            note: '结构正文'
          });
        }

        const currentLyricJson = bucket.outputs.lyric?.lyricStructureJson || null;
        if (!currentLyricJson || lyricStructureHasGeneratedExplanations(currentLyricJson)) {
          return bucket.outputs.lyric;
        }

        const explained = await enrichLyricStructureWithExplanations(apiKey, currentLyricJson);
        bucket.outputs.lyric = {
          ...bucket.outputs.lyric,
          lyricStructureJson: explained.json || currentLyricJson,
          lyricStructuredDraft: renderLyricStructureFromJson(explained.json || currentLyricJson),
          usageLyricExplain: explained.usage || null
        };
        cache.updatedAt = nowIso();
        writeTaskCache(cacheKey, cache);

        pushCostRow(actionRows, {
          part: '理解内容',
          model: LYRIC_EXPLANATION_MODEL,
          cost: calcPlusTaskCost(explained.usage || null),
          note: '右侧逐行解释'
        });
        return bucket.outputs.lyric;
      }

      const asr = await ensureAsrResult();
      const result = await runPostProcessTasks(apiKey, raw.text || '', asr.text || '', {
        includeCombined: false,
        includeTags: false,
        includeAnnotation: false,
        includeAllTagVariants: false,
        includeLyric: true,
        logger: requestLogger,
        labelPrefix: `cache_${model.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_lyric`,
        sourceModel: model,
        lyricIncludeExplanations: false
      });

      bucket.outputs.lyric = {
        lyricStructuredDraft: result.lyricStructuredDraft || '',
        lyricStructureJson: result.lyricStructureJson || null,
        usageLyricDraft: result.usage?.lyricDraft || null,
        usageLyricExplain: null
      };
      cache.updatedAt = nowIso();
      writeTaskCache(cacheKey, cache);

      pushCostRow(actionRows, {
        part: '歌词结构正文',
        model: 'qwen3.5-plus',
        cost: calcPlusTaskCost(result.usage?.lyricDraft || null),
        note: '结构正文'
      });
      return bucket.outputs.lyric;
    };

    const modelErrors = {};
    const needsAsr = action === 'understand' || action === 'lyric' || action === 'lyric_explain';
    const asrPromise = needsAsr ? ensureAsrResult() : null;

    if (action === 'understand') {
      const [asrResult, tagResult, getiResult] = await Promise.allSettled([
        asrPromise,
        ensureTagResult(CAPTIONER_MODEL),
        ensureGetiResult(CAPTIONER_MODEL)
      ]);

      if (asrResult.status === 'rejected') {
        const asrError = formatSourceError(usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'Qwen3-ASR-Flash', asrResult.reason?.message || 'ASR 调用失败');
        requestLogger.error('asr_generation_failed', { message: asrError });
        return res.status(500).json({ error: asrError, requestId: requestLogger.requestId });
      }

      if (tagResult.status === 'rejected') {
        const tagError = formatSourceError('标签C', tagResult.reason?.message || '标签C 生成失败');
        requestLogger.error('output_generation_failed', { model: CAPTIONER_MODEL, action, message: tagError });
        return res.status(500).json({ error: tagError, requestId: requestLogger.requestId });
      }

      if (getiResult.status === 'rejected') {
        requestLogger.error('foundation_summary_generation_failed', {
          model: CAPTIONER_MODEL,
          action,
          message: getiResult.reason?.message || 'Captioner 中文摘要生成失败'
        });
      }

      return res.json(buildGenerateOutputResponse());
    }

    const actionResultsPromise = Promise.allSettled(targetModels.map(model => ensureActionOutput(model)));

    if (needsAsr) {
      try {
        await asrPromise;
      } catch (error) {
        const asrError = formatSourceError(usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'Qwen3-ASR-Flash', error?.message || 'ASR 调用失败');
        requestLogger.error('asr_generation_failed', { message: asrError });
        return res.status(500).json({ error: asrError, requestId: requestLogger.requestId });
      }
    }

    const settledResults = await actionResultsPromise;
    let successCount = 0;
    settledResults.forEach((result, index) => {
      const model = targetModels[index];
      if (result.status === 'fulfilled') {
        successCount += 1;
        return;
      }

      const sourceName = 'Qwen3-Omni-Captioner';
      modelErrors[model] = formatSourceError(sourceName, result.reason?.message || '后处理失败');
      requestLogger.error('output_generation_failed', { model, action, message: modelErrors[model] });
    });

    if (!successCount) {
      const firstError = modelErrors[CAPTIONER_MODEL] || '没有可用结果';
      return res.status(500).json({ error: firstError, requestId: requestLogger.requestId });
    }

    return res.json(buildGenerateOutputResponse());
  } catch (error) {
    requestLogger.error('generate_output_failed', { action, message: error?.message || 'generate-output failed' });
    return res.status(500).json({
      error: error?.message || 'generate-output failed',
      requestId: requestLogger.requestId
    });
  } finally {
    releaseTempPublicAudio(tempPublicAudio?.token);
    fs.existsSync(filePath) && fs.unlinkSync(filePath);
  }
});

// API endpoint to analyze audio
app.post('/api/analyze', upload.single('audio'), async (req, res) => {
  const analyzeStartedAt = Date.now();
  const requestLogger = createRequestLogger('analyze', {
    method: req.method,
    path: req.path,
    ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '',
  });
  const createdAt = nowIso();

  const updateAnalyzeState = (status, extra = {}) => {
    writeAnalysisResult(requestLogger.requestId, {
      requestId: requestLogger.requestId,
      scope: 'analyze',
      status,
      createdAt,
      updatedAt: nowIso(),
      ...extra
    });
  };

  const finalizeAnalyzeError = (errorMessage, extra = {}) => {
    updateAnalyzeState('error', {
      success: false,
      error: errorMessage,
      ...extra
    });
  };

  updateAnalyzeState('pending', { success: false });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify({ requestId: requestLogger.requestId, ...data })}\n\n`);
  };

  const TOTAL_STEPS = 3;
  let latestProgressPercent = 0;
  const clampProgressPercent = value => {
    if (!Number.isFinite(value)) return latestProgressPercent;
    return Math.max(0, Math.min(100, Math.round(value)));
  };
  const mapProgressRange = (completed, total, start, end) => {
    if (!total || total <= 0) return clampProgressPercent(end);
    const ratio = Math.max(0, Math.min(1, completed / total));
    return clampProgressPercent(start + (end - start) * ratio);
  };
  const sendProgress = ({ percent, ...data } = {}) => {
    if (Number.isFinite(percent)) {
      latestProgressPercent = Math.max(latestProgressPercent, clampProgressPercent(percent));
    }
    sendEvent('progress', {
      totalSteps: TOTAL_STEPS,
      elapsedMs: Date.now() - analyzeStartedAt,
      ...data,
      percent: latestProgressPercent
    });
  };

  const apiKey = req.headers['x-api-key'] || process.env.DASHSCOPE_API_KEY;
  if (!apiKey) {
    finalizeAnalyzeError('API Key is required');
    sendEvent('error', { error: 'API Key is required' });
    return res.end();
  }

  if (!req.file) {
    requestLogger.error('request_missing_file');
    finalizeAnalyzeError('Audio file is required');
    sendEvent('error', { error: 'Audio file is required' });
    return res.end();
  }

  requestLogger.info('request_received', {
    filename: req.file.originalname,
    sizeBytes: req.file.size
  });

  const ext = path.extname(req.file.originalname).toLowerCase();
  const allowedFormats = ['.mp3', '.wav', '.aac', '.amr', '.3gp', '.3gpp'];
  if (!allowedFormats.includes(ext)) {
    fs.unlinkSync(req.file.path);
    requestLogger.error('request_invalid_format', { ext });
    finalizeAnalyzeError(`不支持 ${ext.replace('.', '').toUpperCase()} 格式，请上传 MP3、WAV、FLAC、OGG 或 AAC 文件`);
    sendEvent('error', { error: `不支持 ${ext.replace('.', '').toUpperCase()} 格式，请上传 MP3、WAV、FLAC、OGG 或 AAC 文件` });
    return res.end();
  }

  if (req.file.size > DEFAULT_MAX_FILE_SIZE) {
    fs.unlinkSync(req.file.path);
    requestLogger.error('request_file_too_large', { sizeBytes: req.file.size, maxBytes: DEFAULT_MAX_FILE_SIZE });
    finalizeAnalyzeError(`文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，当前这版最多支持 7MB。可以先压缩一下，或裁短后再试。`);
    sendEvent('error', { error: `文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，当前这版最多支持 7MB。可以先压缩一下，或裁短后再试。` });
    return res.end();
  }

  try {
    const userPrompt = (req.body.prompt || '').trim();
    const normalPrompt = userPrompt ? `${DEFAULT_OMNI_PROMPT}\n\n【额外要求】\n${userPrompt}` : DEFAULT_OMNI_PROMPT;
    const enableTagExtraction = req.body.enableTagExtraction === 'true';
    const requestedModel = CAPTIONER_MODEL;

    requestLogger.info('analysis_config', {
      requestedModel,
      enableTagExtraction,
      analyzeAsrMode: ANALYZE_ASR_MODE
    });
    sendProgress({
      step: 1,
      stageLabel: '步骤 1/3 · 准备输入',
      percent: 6,
      message: '正在校验文件并准备音频数据...',
      detail: '文件已上传，正在读取音频并生成分析请求。'
    });

    const filePath = req.file.path;
    const fileBuffer = fs.readFileSync(filePath);
    const base64Audio = fileBuffer.toString('base64');
    const ext2 = path.extname(req.file.originalname).toLowerCase();
    const maxSize = MODEL_SIZE_LIMITS[requestedModel] || DEFAULT_MAX_FILE_SIZE;
    if (req.file.size > maxSize) {
      fs.unlinkSync(filePath);
      requestLogger.error('request_file_exceeds_model_limit', { sizeBytes: req.file.size, maxBytes: maxSize, model: requestedModel });
      finalizeAnalyzeError(`文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，当前模型最大支持 ${(maxSize / 1024 / 1024).toFixed(0)}MB`);
      sendEvent('error', { error: `文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，当前模型最大支持 ${(maxSize / 1024 / 1024).toFixed(0)}MB` });
      return res.end();
    }

    const audioFormat = ext2.replace('.', '');
    const mimeTypes = { '.mp3': 'audio/mp3', '.wav': 'audio/wav', '.aac': 'audio/aac', '.amr': 'audio/amr', '.3gp': 'audio/3gpp', '.3gpp': 'audio/3gpp' };
    const mimeType = mimeTypes[ext2] || 'audio/mp3';
    const publicBaseUrl = inferPublicBaseUrl(req);
    const canUsePublicFileAsr = isPubliclyReachableBaseUrl(publicBaseUrl);
    const usePublicFileAsr = ANALYZE_ASR_MODE === 'filetrans'
      ? canUsePublicFileAsr
      : ANALYZE_ASR_MODE === 'auto'
        ? canUsePublicFileAsr
        : false;
    const tempPublicAudio = usePublicFileAsr
      ? registerTempPublicAudio(filePath, mimeType, req.file.originalname || path.basename(filePath), publicBaseUrl)
      : null;

    requestLogger.info('audio_prepared', {
      mimeType,
      audioFormat,
      analyzeAsrMode: ANALYZE_ASR_MODE,
      usePublicFileAsr,
      hasPublicAudioUrl: !!tempPublicAudio?.url
    });

    const coreTaskTotal = 2;
    const coreProgressMessage = `正在生成 Qwen3-Omni-Captioner 结果和 ${usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'Qwen3-ASR-Flash'} 转写...`;
    let coreTaskCompleted = 0;
    const reportCoreTaskProgress = label => {
      coreTaskCompleted += 1;
      sendProgress({
        step: 1,
        stageLabel: '步骤 1/3 · 核心分析',
        percent: mapProgressRange(coreTaskCompleted, coreTaskTotal, 14, 52),
        message: coreProgressMessage,
        detail: `核心任务 ${coreTaskCompleted}/${coreTaskTotal}${label ? `，已完成：${label}` : ''}`
      });
    };

    sendProgress({
      step: 1,
      stageLabel: '步骤 1/3 · 核心分析',
      percent: 14,
      message: coreProgressMessage,
      detail: `核心任务 0/${coreTaskTotal}`
    });

    let asrTranscript = '';
    let asrAnnotations = [];
    let usageAsr = null;
    let asrProvider = usePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL;
    let audioDescription = '';
    let usageOmni = null;
    let optimizedDescription = '';
    let getiPrompt = { zh: '', en: '' };
    let audioAnnotation = '';
    let lyricStructuredDraft = '';
    let lyricStructureJson = null;
    let structuredTags = null;
    let readableVersion = '';
    let structuredTagsV2 = null;
    let readableVersionV2 = '';
    let structuredTagsV3 = null;
    let readableVersionV3 = '';
    let usageCombined = null;
    let usageAnnotation = null;
    let usageLyricDraft = null;
    let usageTags = null;
    let usageTagsV2 = null;
    let usageTagsV3 = null;
    let usagePrimaryTypeDecision = null;
    let primaryTypeDecision = null;
    let costBreakdown = null;

    try {
      const trackedCaptionerPromise = runTimedTask(requestLogger, 'captioner', () => callCaptioner(apiKey, base64Audio, mimeType), { model: CAPTIONER_MODEL })
        .then(value => {
          reportCoreTaskProgress('Qwen3-Omni-Captioner');
          return { status: 'fulfilled', value };
        })
        .catch(reason => {
          reportCoreTaskProgress('Qwen3-Omni-Captioner');
          return { status: 'rejected', reason };
        });

      const trackedAsrPromise = runTimedTask(requestLogger, 'asr', () => callAsr(apiKey, {
        base64Audio,
        mimeType,
        fileUrl: tempPublicAudio?.url || ''
      }), { provider: usePublicFileAsr ? ASR_FILETRANS_MODEL : ASR_MODEL })
        .then(value => {
          reportCoreTaskProgress(usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'Qwen3-ASR-Flash');
          return { status: 'fulfilled', value };
        })
        .catch(reason => {
          reportCoreTaskProgress(usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'Qwen3-ASR-Flash');
          return { status: 'rejected', reason };
        });

      const captionerTask = await trackedCaptionerPromise;
      if (!captionerTask || captionerTask.status !== 'fulfilled') {
        throw new Error(formatSourceError('Qwen3-Omni-Captioner', captionerTask?.reason?.message || 'Captioner 模型调用失败'));
      }

      audioDescription = captionerTask.value.text || '';
      usageOmni = captionerTask.value.usage || null;

      const quickProgressMessage = enableTagExtraction
        ? 'Captioner 原始文字已就绪，正在先生成标签 C 和风格提示 结构版（GETI）...'
        : 'Captioner 原始文字已就绪，正在先生成风格提示 结构版（GETI）...';
      const quickTaskCount = enableTagExtraction ? 2 : 1;
      const quickProgressStart = 56;
      const quickProgressEnd = 76;

      sendProgress({
        step: 2,
        stageLabel: '步骤 2/3 · 核心结果返回',
        percent: quickProgressStart,
        message: quickProgressMessage,
        detail: `快速任务 0/${quickTaskCount}`
      });

      const quickPostProcess = await runPostProcessTasks(apiKey, audioDescription, '', {
        includeCombined: true,
        includeTags: enableTagExtraction,
        includeAnnotation: false,
        includeAllTagVariants: false,
        includeLyric: false,
        logger: requestLogger,
        labelPrefix: 'primary_fast',
        sourceModel: CAPTIONER_MODEL,
        filename: req.file.originalname || '',
        onTaskProgress: ({ label, completed, total }) => {
          sendProgress({
            step: 2,
            stageLabel: '步骤 2/3 · 核心结果返回',
            percent: mapProgressRange(completed, total, quickProgressStart, quickProgressEnd),
            message: quickProgressMessage,
            detail: `快速任务 ${completed}/${total}${label ? `，已完成：${label}` : ''}`
          });
        }
      });

      optimizedDescription = quickPostProcess.optimizedDescription;
      getiPrompt = quickPostProcess.getiPrompt;
      audioAnnotation = quickPostProcess.audioAnnotation;
      structuredTags = quickPostProcess.structuredTags;
      readableVersion = quickPostProcess.readableVersion;
      structuredTagsV2 = quickPostProcess.structuredTagsV2;
      readableVersionV2 = quickPostProcess.readableVersionV2;
      structuredTagsV3 = quickPostProcess.structuredTagsV3;
      readableVersionV3 = quickPostProcess.readableVersionV3;
      primaryTypeDecision = quickPostProcess.primaryTypeDecision || null;
      usageCombined = quickPostProcess.usage.combined;
      usageAnnotation = quickPostProcess.usage.annotation;
      usagePrimaryTypeDecision = quickPostProcess.usage.primaryTypeDecision;
      usageTags = quickPostProcess.usage.tags;
      usageTagsV2 = quickPostProcess.usage.tagsV2;
      usageTagsV3 = quickPostProcess.usage.tagsV3;

      sendEvent('partial_result', {
        partial: true,
        requestedModel,
        resultModel: requestedModel,
        audioDescription,
        optimizedDescription,
        structuredTags,
        readableVersion,
      structuredTagsV2,
      readableVersionV2,
      structuredTagsV3,
      readableVersionV3,
      primaryTypeDecision,
      tagPipelineVersion: primaryTypeDecision ? TAG_C_PIPELINE_VERSION : '',
      getiPrompt,
      lyricPending: true,
      totalElapsedMs: Date.now() - analyzeStartedAt
    });

      sendProgress({
        step: 3,
        stageLabel: '步骤 3/3 · 歌词结构补全',
        percent: 78,
        message: '标签C 和风格提示 结构版（GETI）已返回，正在继续生成歌词结构...',
        detail: '现在可以先查看前 3 项，歌词结构完成后会自动补齐。'
      });

      const asrTask = await trackedAsrPromise;
      if (!asrTask || asrTask.status !== 'fulfilled') {
        throw new Error(formatSourceError(usePublicFileAsr ? 'Qwen3-ASR-Flash-FileTrans' : 'ASR', asrTask?.reason?.message || 'ASR API request failed'));
      }

      asrTranscript = (asrTask.value.text || '').trim();
      asrAnnotations = Array.isArray(asrTask.value.annotations) ? asrTask.value.annotations : [];
      usageAsr = asrTask.value.usage || null;
      asrProvider = asrTask.value.provider || asrProvider;

      requestLogger.info('asr_result_summary', {
        asrProvider,
        transcriptChars: asrTranscript.length,
        annotationCount: asrAnnotations.length
      });

      if (enableTagExtraction && shouldPromoteSongFromAsr(asrTranscript, primaryTypeDecision)) {
        sendProgress({
          step: 3,
          stageLabel: '步骤 3/3 · 标签纠偏',
          percent: 80,
          message: 'ASR 检测到稳定歌词，正在按歌曲纠偏标签C...',
          detail: '纠偏任务 0/1'
        });

        const correctedTagC = await runTimedTask(
          requestLogger,
          'primary_tag_correction',
          () => generateTagCResult(apiKey, audioDescription, asrTranscript, {
            filename: req.file.originalname || '',
            sourceModel: CAPTIONER_MODEL,
            optimizedDescription
          })
        );

        optimizedDescription = correctedTagC.optimizedDescription || optimizedDescription;
        primaryTypeDecision = correctedTagC.primaryTypeDecision || primaryTypeDecision;
        structuredTagsV3 = correctedTagC.structuredTagsV3 || structuredTagsV3;
        readableVersionV3 = correctedTagC.readableVersionV3 || readableVersionV3;
        if (correctedTagC.usageSummary) {
          usageCombined = mergeTokenUsage(usageCombined, correctedTagC.usageSummary);
        }
        usagePrimaryTypeDecision = mergeTokenUsage(
          usagePrimaryTypeDecision,
          correctedTagC.usagePrimaryTypeDecision
        );
        usageTagsV3 = mergeTokenUsage(
          usageTagsV3,
          correctedTagC.usageTagsV3
        );

        sendProgress({
          step: 3,
          stageLabel: '步骤 3/3 · 标签纠偏',
          percent: 83,
          message: '标签C 一级分类已按 ASR 歌词纠偏为歌曲，正在继续生成歌词结构...',
          detail: '纠偏任务 1/1'
        });
      }

      sendProgress({
        step: 3,
        stageLabel: '步骤 3/3 · 歌词结构补全',
        percent: 84,
        message: '正在基于 Captioner 原始文字 + ASR 转写生成歌词结构...',
        detail: '歌词结构任务 0/1'
      });

      const lyricOnlyPostProcess = await runPostProcessTasks(apiKey, audioDescription, asrTranscript, {
        includeCombined: false,
        includeTags: false,
        includeAnnotation: false,
        includeAllTagVariants: false,
        includeLyric: true,
        logger: requestLogger,
        labelPrefix: 'primary_lyric',
        sourceModel: CAPTIONER_MODEL,
        onTaskProgress: ({ label, completed, total }) => {
          sendProgress({
            step: 3,
            stageLabel: '步骤 3/3 · 歌词结构补全',
            percent: mapProgressRange(completed, total, 84, 94),
            message: '正在基于 Captioner 原始文字 + ASR 转写生成歌词结构...',
            detail: `歌词结构任务 ${completed}/${total}${label ? `，已完成：${label}` : ''}`
          });
        }
      });

      lyricStructuredDraft = lyricOnlyPostProcess.lyricStructuredDraft;
      lyricStructureJson = lyricOnlyPostProcess.lyricStructureJson;
      usageLyricDraft = lyricOnlyPostProcess.usage.lyricDraft;

      costBreakdown = buildCostBreakdown({
        usageOmni,
        usageAsr,
        usageAnnotation,
        usageLyricDraft,
        usageCombined,
        usagePrimaryTypeDecision,
        usageTags,
        usageTagsV2,
        usageTagsV3
      });
    } catch (error) {
      requestLogger.error('analysis_stage_failed', { message: error.message });
      finalizeAnalyzeError(error.message || '分析阶段失败');
      sendEvent('error', { error: error.message });
      return res.end();
    } finally {
      releaseTempPublicAudio(tempPublicAudio?.token);
      fs.existsSync(filePath) && fs.unlinkSync(filePath);
    }

    sendProgress({
      step: 3,
      stageLabel: '步骤 3/3 · 整理返回',
      percent: 97,
      message: '所有结果已生成，正在整理返回数据...',
      detail: '正在写入结果并返回页面。'
    });

    const totalElapsedMs = Date.now() - analyzeStartedAt;
    requestLogger.info('analysis_completed', {
      requestedModel,
      resultModel: requestedModel,
      asrProvider,
      totalCost: costBreakdown.total,
      totalElapsedMs
    });

    const donePayload = {
      success: true,
      requestId: requestLogger.requestId,
      requestedModel,
      resultModel: requestedModel,
      audioDescription,
      asrTranscript,
      asrAnnotations,
      audioAnnotation,
      lyricStructuredDraft,
      lyricStructureJson,
      optimizedDescription,
      structuredTags,
      readableVersion,
      structuredTagsV2,
      readableVersionV2,
      structuredTagsV3,
      readableVersionV3,
      primaryTypeDecision,
      tagPipelineVersion: primaryTypeDecision ? TAG_C_PIPELINE_VERSION : '',
      getiPrompt,
      usage: {
        omni: usageOmni,
        asr: usageAsr,
        asrProvider,
        annotation: usageAnnotation,
        lyricDraft: usageLyricDraft,
        combined: usageCombined,
        primaryTypeDecision: usagePrimaryTypeDecision,
        tags: usageTags,
        tagsV2: usageTagsV2,
        tagsV3: usageTagsV3
      },
      cost: costBreakdown,
      totalElapsedMs
    };

    updateAnalyzeState('done', {
      success: true,
      data: donePayload,
      resultModel: requestedModel,
      requestedModel,
      asrProvider,
      totalCost: costBreakdown.total,
      totalElapsedMs
    });

    sendProgress({
      step: 3,
      stageLabel: '步骤 3/3 · 完成',
      percent: 100,
      message: '分析完成，结果已准备好。',
      detail: '正在展示分析结果。'
    });
    sendEvent('done', donePayload);
    res.end();
  } catch (error) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    console.error('Error:', error);
    requestLogger.error('analysis_unhandled_error', { message: error.message });
    finalizeAnalyzeError('Internal server error', { message: error.message || 'Unknown error' });
    sendEvent('error', { error: 'Internal server error', message: error.message });
    res.end();
  }
});

// Create uploads directory if not exists
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

// Create public directory if not exists
if (!fs.existsSync('public')) {
  fs.mkdirSync('public');
}

// Create data directory if not exists
if (!fs.existsSync('data')) {
  fs.mkdirSync('data');
}

// --- Library API endpoints ---

// POST /api/library - Add entry (auto-save after analysis)
app.post('/api/library', (req, res) => {
  try {
    const {
      descriptionMode,
      filename, duration, bpm, key, scale, audioDescription, asrTranscript, audioAnnotation, getiPrompt, getiPromptV2, lyricStructuredDraft, lyricStructureJson, optimizedDescription,
      structuredTags, readableVersion, structuredTagsV2, readableVersionV2, structuredTagsV3, readableVersionV3,
      primaryTypeDecision, tagPipelineVersion,
      requestedModel, resultModel, cacheKey, cacheKeys, audioHash, promptHash
    } = req.body;
    const normalizedTagPayload = normalizeStructuredTagPayloadV3(structuredTagsV3 || '', readableVersionV3 || '');
    const baseStructuredTags = structuredTags || normalizedTagPayload.structuredTags || '';
    const baseReadableVersion = readableVersion || normalizedTagPayload.readableVersion || '';
    if (!filename || !baseStructuredTags) {
      return res.status(400).json({ error: 'filename and structuredTags are required' });
    }

    const fields = extractLibraryFields(baseStructuredTags);
    const lib = readLibrary();

    // Deduplicate by filename: update existing entry
    const existingIdx = lib.items.findIndex(i => i.filename === filename);
    const existingItem = existingIdx >= 0 ? lib.items[existingIdx] : null;
    const sanitizedStructuredTagsV3 = sanitizeStructuredTagsV3(normalizedTagPayload.structuredTags || '');
    const mergedCacheKeys = normalizeCacheKeyList(existingItem?.cacheKeys, existingItem?.cacheKey, cacheKeys, cacheKey);
    const entry = {
      id: existingItem?.id || crypto.randomUUID(),
      filename,
      addedAt: new Date().toISOString(),
      duration: duration || 0,
      descriptionMode: descriptionMode || 'normal',
      bpm: bpm || null,
      key: key || null,
      scale: scale || null,
      ...fields,
      optimizedDescription: optimizedDescription || '',
      audioDescription: audioDescription || '',
      asrTranscript: asrTranscript || '',
      audioAnnotation: audioAnnotation || '',
      getiPrompt: {
        zh: getiPrompt?.zh || '',
        en: getiPrompt?.en || ''
      },
      getiPromptV2: normalizeGetiPromptV2(getiPromptV2 || emptyGetiPromptV2()),
      lyricStructuredDraft: lyricStructuredDraft || '',
      lyricStructureJson: lyricStructureJson || null,
      structuredTags: baseStructuredTags,
      readableVersion: baseReadableVersion,
      structuredTagsV2: structuredTagsV2 || '',
      readableVersionV2: readableVersionV2 || '',
      structuredTagsV3: sanitizedStructuredTagsV3,
      readableVersionV3: normalizedTagPayload.readableVersion || '',
      primaryTypeDecision: normalizePrimaryTypeDecision(primaryTypeDecision),
      tagPipelineVersion: String(tagPipelineVersion || existingItem?.tagPipelineVersion || '').trim(),
      requestedModel: requestedModel || '',
      resultModel: resultModel || '',
      cacheKey: String(cacheKey || existingItem?.cacheKey || mergedCacheKeys[mergedCacheKeys.length - 1] || '').trim(),
      cacheKeys: mergedCacheKeys,
      audioHash: String(audioHash || existingItem?.audioHash || '').trim(),
      promptHash: String(promptHash || existingItem?.promptHash || '').trim()
    };

    if (existingIdx >= 0) {
      lib.items[existingIdx] = entry;
    } else {
      lib.items.push(entry);
    }

    writeLibrary(lib);
    res.json({ success: true, id: entry.id });
  } catch (error) {
    console.error('Library save error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/library - List/query entries
app.get('/api/library', (req, res) => {
  try {
    const lib = readLibrary();
    let items = lib.items;

    const { primaryType, secondaryTag, mood, instrument, minDuration, maxDuration } = req.query;

    if (primaryType) {
      items = items.filter(i => i.primaryType === primaryType);
    }
    if (secondaryTag) {
      items = items.filter(i => i.secondaryTags.some(t => t.tag === secondaryTag));
    }
    if (mood) {
      items = items.filter(i => i.moodTags.some(t => t.tag === mood));
    }
    if (instrument) {
      items = items.filter(i => i.instrumentTags.some(t => t.tag === instrument));
    }
    if (minDuration) {
      items = items.filter(i => i.duration >= Number(minDuration));
    }
    if (maxDuration) {
      items = items.filter(i => i.duration <= Number(maxDuration));
    }

    res.json({ success: true, items, total: items.length });
  } catch (error) {
    console.error('Library query error:', error);
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/library/:id - Remove entry
app.delete('/api/library/:id', (req, res) => {
  try {
    const lib = readLibrary();
    const idx = lib.items.findIndex(i => i.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Not found' });
    const entry = lib.items[idx];
    const matchedCacheKeys = findTaskCacheKeysForLibraryItem(entry);
    const cacheCleanup = deleteTaskCacheEntries(matchedCacheKeys);
    if (cacheCleanup.errors.length) {
      console.error('Library delete cache cleanup errors:', cacheCleanup.errors);
    }
    lib.items.splice(idx, 1);
    writeLibrary(lib);
    res.json({
      success: true,
      removedTaskCache: cacheCleanup.removedCount,
      removedTaskCacheKeys: cacheCleanup.removedKeys,
      taskCacheErrors: cacheCleanup.errors
    });
  } catch (error) {
    console.error('Library delete error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/library/facets - Get available filter options
app.get('/api/library/facets', (req, res) => {
  try {
    const lib = readLibrary();
    const facets = {
      primaryTypes: [],
      songStyles: [],
      usageScenes: [],
      moods: [],
      instruments: []
    };
    const sets = {
      primaryTypes: new Set(),
      songStyles: new Set(),
      usageScenes: new Set(),
      moods: new Set(),
      instruments: new Set()
    };

    lib.items.forEach(item => {
      if (item.primaryType && item.primaryType !== 'unknown') sets.primaryTypes.add(item.primaryType);
      item.secondaryTags?.forEach(t => {
        if (item.primaryType === '歌曲') sets.songStyles.add(t.tag);
        else if (item.primaryType === '配乐') sets.usageScenes.add(t.tag);
      });
      item.moodTags?.forEach(t => sets.moods.add(t.tag));
      item.instrumentTags?.forEach(t => sets.instruments.add(t.tag));
    });

    facets.primaryTypes = [...sets.primaryTypes];
    facets.songStyles = [...sets.songStyles];
    facets.usageScenes = [...sets.usageScenes];
    facets.moods = [...sets.moods];
    facets.instruments = [...sets.instruments];

    res.json({ success: true, facets });
  } catch (error) {
    console.error('Library facets error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Global multer error handler
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      error: `文件太大，请上传小于 7MB 的音频文件`
    });
  }
  next(err);
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
