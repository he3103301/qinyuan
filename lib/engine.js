'use strict';

/**
 * 清源网络信息核查智能体 —— 核心引擎
 * 纯 Node.js 标准库实现：中文 bigram 分词、BM25 检索、朴素贝叶斯主题分类、
 * 声明抽取、证据约束判定、传播风险信号识别。
 * 不依赖外部大模型或网络，保证结果可复现、可解释。
 */

const VERDICTS = {
  refuted: { key: 'refuted', label: '不实', conclusion: '与权威证据相矛盾', tone: 'bad' },
  supported: { key: 'supported', label: '属实', conclusion: '有权威证据支持', tone: 'good' },
  misleading: { key: 'misleading', label: '误导', conclusion: '说法不准确，容易造成误解', tone: 'warn' },
  insufficient: { key: 'insufficient', label: '证据不足', conclusion: '暂不判定，等待更多权威证据', tone: 'muted' }
};

const DEFAULT_CONFIG = {
  bm25: { k1: 1.5, b: 0.65 },
  fieldWeights: { claim: 3, aliases: 2, keywords: 2, explanation: 1, evidence: 1 },
  thresholds: {
    minCoverage: 0.18,
    minScore: 5,
    minConfidence: 0.55,
    conflictRatio: 0.9,
    categoryBoost: 0.06
  },
  maxInputChars: 1200,
  topK: 3
};

// 去掉对检索没有帮助的口头语、疑问词二元组（保留否定词：不会、不是、没有、不能）
const STOP_BIGRAMS = new Set([
  '请问', '帮我', '麻烦', '一下', '这个', '那个', '什么', '怎么', '么样', '真的', '的吗', '是真', '这是', '是这',
  '听说', '据说', '网上', '消息', '告诉', '知道', '我们', '你们', '他们', '就是', '还是', '或者', '但是',
  '因为', '所以', '如果', '那么', '已经', '现在', '最近', '看到', '大家', '可以', '一个', '一则', '这条',
  '是否', '属实', '是不', '不是真', '是真吗', '的吗', '有没', '没有吗'
]);
const STOP_SINGLE = new Set(['的', '了', '吗', '呢', '啊', '吧', '呀', '着', '过', '和', '与', '及', '或', '在', '是']);

const SIGNAL_RULES = [
  { key: 'absolute', name: '绝对化表达', weight: 14, terms: ['百分百', '100%', '一定能', '绝对', '肯定会', '必然', '所有', '永远', '彻底', '根治', '无副作用', '包治', '绝不会', '肯定能'] },
  { key: 'emotion', name: '情绪化煽动', weight: 14, terms: ['速转', '紧急', '震惊', '速看', '转给', '别错过', '太可怕', '出大事', '不转不是', '赶紧看', '马上扩散'] },
  { key: 'source', name: '来源模糊', weight: 12, terms: ['网传', '据说', '听说', '有人说', '内部消息', '朋友的朋友', '不便透露', '消息人士', '群里都在传', '朋友圈都在转'] },
  { key: 'urgency', name: '催促行动', weight: 8, terms: ['马上转发', '立即转发', '快转', '赶紧转发', '火速', '务必转发'] },
  { key: 'authority', name: '模糊权威背书', weight: 10, terms: ['专家说', '专家称', '科学家说', '诺贝尔奖', '院士说', '医学证明', '央视曝光'] }
];

// 主题分类的领域词表先验：每个主题两段泛化词串，在训练时作为弱监督样本加入。
// 词表只描述领域常用词，不包含任何待核查声明的结论或来源。
const TOPIC_SEED_TEXTS = {
  "健康 医疗 疾病 医院 医生 药品 药物 疫苗 症状 治疗 预防 致癌 辐射 睡眠 作息 营养 保健 养生 减肥 血压 血糖 体检 免疫力 病毒 细菌 抗生素 用药 康复 患者 身体": "健康",
  "每天 喝水 饮水 排毒 电子烟 戒烟 吸烟 头孢 阿莫西林 感冒 流感 发烧 癌症 健康风险 摄入量 剂量 副作用 食品 热量": "健康",
  "食品 食物 吃 食用 食材 水果 蔬菜 苹果 柿子 螃蟹 味精 隔夜菜 有机 零添加 配料表 添加剂 防腐剂 标签 保质期 厨房 烹饪 加热 生熟 冷藏 清洗 味道 饮料 零食 外卖 营养 膳食": "食品",
  "吃 喝 食用 隔夜 加热 冷藏 变质 中毒 拉肚子 肠胃 相克 搭配 致癌物 果蜡 农残 兽药 保质期 生产日期 成分 配料": "食品",
  "教育 校园 学校 学生 教师 老师 同学 课堂 课程 作业 考试 中考 高考 学制 招生 升学 毕业 学历 学位 认证 收费 教育部 欺凌 体罚 惩戒 校规 手机 睡眠 作息": "教育校园",
  "小学 中学 初中 高中 大学 高校 入学 报名 学费 专业 培训 教材 补课 家长 班级 假期 实习 毕业证 学信网": "教育校园",
  "网络 AI 人工智能 互联网 平台 视频 直播 账号 手机 电脑 软件 数据 算法 模型 生成 合成 标识 信息 隐私 安全 密码 验证码 屏幕共享 电信 诈骗 反诈 刷单 返利 点赞 关注 任务 兼职 银行卡 电话卡 96110 转账 熟人": "网络AI",
  "黑客 木马 病毒 链接 二维码 钓鱼 信息泄露 人脸 声音 换脸 语音克隆 机器人 大模型 聊天 自动化 内容 数字 智能": "网络AI",
  "政策 法规 条例 政府 部门 社保 医保 养老金 公积金 个税 税收 户籍 婚姻 登记 产权 住宅 房屋 驾驶证 记分 交通 违法 处罚 补贴 费用 办理 申请 待遇 缴费 断缴 全国通办": "政策民生",
  "制度 改革 新规 通知 官方 回应 公众 居民 个人 家庭 退休 就业 医疗 保险 补偿 收费 标准 机关 事业单位 权益 证明 材料 窗口 业务": "政策民生",
  "社会 热点 新闻 事件 事故 灾害 救援 急救 安全 地震 溺水 中暑 公交 坠江 村超 足协 比赛 体育 城市 交通 舆情 谣言 反转 现场 目击 网传 重庆 上海 贵州 北京": "社会热点",
  "突发 通报 警方 警方通报 调查 发生 原因 死亡 受伤 失踪 打捞 坠落 火灾 洪灾 台风 天气 反转 真相 传说 网友 热搜 争议 官方 辟谣": "社会热点",
};

function topicSeedSamples() {
  return Object.entries(TOPIC_SEED_TEXTS).map(([text, label]) => ({ text, label }));
}

function normalizeText(input) {
  return String(input == null ? '' : input)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[“”"'‘’《》【】（）()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanForDisplay(input) {
  return String(input == null ? '' : input).replace(/\s+/g, ' ').trim();
}

/**
 * 中文短文本分词：CJK 连续串切成字符二元组，ASCII 连续串作为整词。
 * 不依赖词典，对口语化、错别字和未登录词更稳健。
 */
function tokenize(input) {
  const s = normalizeText(input);
  const tokens = [];
  const segs = s.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) || [];
  for (const seg of segs) {
    if (/^[a-z0-9]+$/.test(seg)) {
      if (seg.length >= 2 || /\d/.test(seg)) tokens.push(seg);
      continue;
    }
    if (seg.length === 1) {
      if (!STOP_SINGLE.has(seg)) tokens.push(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bg)) tokens.push(bg);
    }
  }
  return tokens;
}

function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}

function scanTerms(text, terms) {
  const s = normalizeText(text).replace(/\s+/g, '');
  const hits = [];
  for (const t of terms) {
    const nt = normalizeText(t).replace(/\s+/g, '');
    if (nt && s.includes(nt)) hits.push(t);
  }
  return hits;
}

function stripPrompt(sentence) {
  let t = String(sentence || '').trim();
  t = t.replace(/^[\s"“”'‘’《》]+|[\s"“”'‘’《》]+$/g, '');
  t = t.replace(/^(?:请问一下|请问|请帮忙核查一下|请帮忙核查|请帮我核查一下|请帮我核查|帮我核查一下|帮我核查|帮我看看|麻烦帮我|我想知道|想请教一下|网上在传|网上传言|网上说|网传|最近网传|最近在传|最近看到一条消息说|看到一条消息说|看到有人说|听说|据说|有人说|有人称|有消息称)[，,:：\s]*/, '');
  t = t.replace(/[，,：:\s]*(?:这是真的吗|是真的吗|这是真的假的|是真的假的|真的假的|是否属实|属实吗|对吗|对不对|是不是真的|是真的还是假的|真的还是假的|是真是假)[？?！!。.\s]*$/, '');
  t = t.replace(/^[，,：:\s]+|[？?！!。.\s]+$/g, '');
  t = t.replace(/[吗呢啊吧]$/, '');
  return t.trim();
}

/**
 * 从句段中抽取最像“可核查断言”的一句，并去掉“网传/是真的吗”等包装语。
 */
function extractClaim(input) {
  const raw = String(input == null ? '' : input).replace(/\r/g, '').trim();
  const pieces = raw.split(/[。！？!?；;\n]+/).map(s => s.trim()).filter(Boolean);
  let best = null;
  for (const piece of pieces) {
    const claim = stripPrompt(piece);
    if (!claim || claim.length < 4) continue;
    let score = 0;
    if (/(会|不会|能|不能|可以|不可以|导致|造成|致癌|含有|属于|需要|必须|禁止|支持|反对|增加|降低|影响|引起|等于|超过|低于|将于|将在|已经|正在|可以带|不能带|免费|收费|取消|实行|实施|是|有|没有)/.test(claim)) score += 2;
    if (/(网传|据说|听说|消息称|通知|公告|专家称|研究表明)/.test(claim)) score += 0.6;
    if (claim.length >= 8 && claim.length <= 80) score += 1;
    if (/[吗呢啊吧]$/.test(claim)) score -= 0.8;
    score += Math.min(claim.length, 60) / 120;
    if (!best || score > best.score) best = { claim, score, original: piece };
  }
  return best;
}

function detectSignals(text) {
  const signals = [];
  let total = 0;
  const cleaned = normalizeText(text);
  for (const rule of SIGNAL_RULES) {
    const hits = scanTerms(cleaned, rule.terms);
    if (hits.length) {
      const w = rule.weight * Math.min(1.5, 1 + 0.25 * (hits.length - 1));
      total += w;
      signals.push({ key: rule.key, name: rule.name, hits, weight: Math.round(w * 10) / 10 });
    }
  }
  return { signals, total: Math.round(total * 10) / 10 };
}

class PlainTextNB {
  constructor(alpha) {
    this.alpha = alpha == null ? 1 : alpha;
    this.vocab = new Set();
    this.classCounts = new Map();
    this.tokenCounts = new Map();
    this.totalTokens = new Map();
    this.totalDocs = 0;
  }
  featureTokens(text) {
    return tokenize(text);
  }
  train(samples) {
    this.totalDocs = samples.length;
    for (const s of samples) {
      const label = s.label;
      this.classCounts.set(label, (this.classCounts.get(label) || 0) + 1);
      if (!this.tokenCounts.has(label)) this.tokenCounts.set(label, new Map());
      const m = this.tokenCounts.get(label);
      const toks = this.featureTokens(s.text);
      for (const t of toks) {
        this.vocab.add(t);
        m.set(t, (m.get(t) || 0) + 1);
      }
      this.totalTokens.set(label, (this.totalTokens.get(label) || 0) + toks.length);
    }
    return this;
  }
  predict(text) {
    const counts = new Map();
    const toks = this.featureTokens(text);
    const V = Math.max(1, this.vocab.size);
    let bestLabel = null;
    let bestLog = -Infinity;
    for (const label of this.classCounts.keys()) {
      let logp = Math.log((this.classCounts.get(label) + 1) / (this.totalDocs + this.classCounts.size));
      const m = this.tokenCounts.get(label);
      const total = this.totalTokens.get(label);
      for (const t of toks) {
        if (!this.vocab.has(t)) continue;
        logp += Math.log(((m.get(t) || 0) + this.alpha) / (total + this.alpha * V));
      }
      counts.set(label, logp);
      if (logp > bestLog) { bestLog = logp; bestLabel = label; }
    }
    const probs = {};
    let sum = 0;
    for (const [label, lp] of counts) { const e = Math.exp(lp - bestLog); probs[label] = e; sum += e; }
    for (const label of Object.keys(probs)) probs[label] = probs[label] / (sum || 1);
    return {
      category: bestLabel || '其他',
      confidence: bestLabel ? probs[bestLabel] : 0,
      probs
    };
  }
}

class QingyuanEngine {
  constructor(kb, config) {
    if (!kb || !Array.isArray(kb.items) || !kb.items.length) throw new Error('知识库为空或格式不正确');
    this.kb = kb;
    this.config = Object.assign({}, DEFAULT_CONFIG, config || {});
    this.config.bm25 = Object.assign({}, DEFAULT_CONFIG.bm25, (config && config.bm25) || {});
    this.config.thresholds = Object.assign({}, DEFAULT_CONFIG.thresholds, (config && config.thresholds) || {});
    this.config.fieldWeights = Object.assign({}, DEFAULT_CONFIG.fieldWeights, (config && config.fieldWeights) || {});
    this.items = kb.items;
    this.buildIndex();
    this.trainTopicModel();
  }

  buildIndex() {
    const w = this.config.fieldWeights;
    this.docs = this.items.map((item) => {
      const parts = [
        [item.claim || '', w.claim],
        [(item.aliases || []).join(' '), w.aliases],
        [(item.keywords || []).join(' '), w.keywords],
        [item.explanation || '', w.explanation],
        [(item.evidence || []).join(' '), w.evidence],
        [item.category || '', 1]
      ];
      const tf = new Map();
      let len = 0;
      for (const [text, weight] of parts) {
        const toks = tokenize(text);
        for (let r = 0; r < weight; r++) {
          for (const t of toks) { tf.set(t, (tf.get(t) || 0) + 1); len++; }
        }
      }
      return Object.assign({}, item, { tf, len });
    });
    const N = this.docs.length;
    this.df = new Map();
    let totalLen = 0;
    for (const doc of this.docs) {
      totalLen += doc.len;
      for (const t of doc.tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
    this.avgdl = totalLen / N || 1;
    this.idfUnseen = Math.log(1 + (N + 0.5) / 0.5);
  }

  idf(token) {
    const df = this.df.get(token) || 0;
    if (!df) return this.idfUnseen;
    return Math.log(1 + (this.docs.length - df + 0.5) / (df + 0.5));
  }

  scoreDoc(qTokens, doc) {
    const k1 = this.config.bm25.k1;
    const b = this.config.bm25.b;
    let score = 0, matchedIdf = 0, totalIdf = 0;
    const matchedTerms = [];
    const seen = new Set();
    for (const q of qTokens) {
      if (seen.has(q)) continue;
      seen.add(q);
      const idf = this.idf(q);
      totalIdf += idf;
      const tf = doc.tf.get(q) || 0;
      if (tf > 0) {
        matchedIdf += idf;
        matchedTerms.push(q);
        score += idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * doc.len / this.avgdl));
      }
    }
    return { score, coverage: totalIdf ? matchedIdf / totalIdf : 0, matchedTerms, totalIdf, matchedIdf };
  }

  trainTopicModel() {
    const samples = this.items.map((it) => ({
      label: it.category || '其他',
      text: [it.claim || '', (it.aliases || []).join(' '), (it.keywords || []).join(' ')].join(' '),
      isItem: true
    }));
    const seeds = topicSeedSamples();
    this.topicModel = new PlainTextNB(1).train(samples.concat(seeds));
    // 确定性 5 折交叉验证：按条目序号轮流分折，不利用测试句的标签；
    // 每一折都把同一份领域词表先验加入训练侧，只对留出的知识库条目计分。
    const K = Math.min(5, samples.length);
    if (K >= 2) {
      let correct = 0;
      for (let fold = 0; fold < K; fold++) {
        const train = samples.filter((_, i) => i % K !== fold).concat(seeds);
        const test = samples.filter((_, i) => i % K === fold);
        const model = new PlainTextNB(1).train(train);
        for (const s of test) {
          if (model.predict(s.text).category === s.label) correct++;
        }
      }
      this.topicCvAccuracy = correct / samples.length;
    } else {
      this.topicCvAccuracy = null;
    }
  }

  predictTopic(text) {
    const r = this.topicModel.predict(text);
    const sorted = Object.keys(r.probs).sort((a, b) => r.probs[b] - r.probs[a]);
    return {
      category: r.category,
      confidence: Math.round(r.confidence * 1000) / 1000,
      top: sorted.slice(0, 3).map(k => ({ category: k, prob: Math.round(r.probs[k] * 1000) / 1000 }))
    };
  }

  buildRisk(verdict, fullText, accepted) {
    const sig = detectSignals(fullText);
    const verdictBase = verdict === 'refuted' ? 24 : verdict === 'misleading' ? 14 : verdict === 'insufficient' ? 8 : 0;
    const score = Math.min(100, Math.round(sig.total + verdictBase));
    const level = score >= 60 ? '高' : score >= 32 ? '中' : '低';
    return {
      score,
      level,
      tone: score >= 60 ? 'bad' : score >= 32 ? 'warn' : 'good',
      signalScore: sig.total,
      verdictBase,
      signals: sig.signals,
      note: sig.signals.length ? '文本中存在诱导传播或削弱可信度的语言信号，请结合证据谨慎转发。' : '未发现明显的情绪化、绝对化或来源模糊表述。'
    };
  }

  buildAdvice(verdict, accepted, risk) {
    const out = [];
    if (verdict === 'refuted') out.push('请勿转发该说法；如需澄清，请引用下方权威来源与发布日期。');
    else if (verdict === 'supported') out.push('可引用该说法，但请注明来源，并注意适用条件与时效。');
    else if (verdict === 'misleading') out.push('不要直接照搬原话，引用前请核对权威来源的完整表述与前提条件。');
    else out.push('当前证据不足，清源不给出真伪结论。建议查阅主管部门或权威机构的原始发布，避免抢发。');
    if (risk && risk.level === '高') out.push('文本含较强的情绪化或催促转发信号，建议先冷静核实再传播。');
    else if (risk && risk.level === '中') out.push('文本存在一定诱导性表述，转发前建议补充出处与日期。');
    if (accepted) out.push('核查结论基于本地知识库的匹配证据，不替代专业机构的最新认定。');
    return out;
  }

  check(input) {
    const started = process.hrtime.bigint();
    const raw = String(input == null ? '' : input);
    if (!raw.trim()) {
      const err = new Error('请输入需要核查的文本。');
      err.code = 'EMPTY_INPUT';
      err.status = 400;
      throw err;
    }
    if (raw.length > this.config.maxInputChars) {
      const err = new Error('输入过长，请控制在 ' + this.config.maxInputChars + ' 字以内。');
      err.code = 'INPUT_TOO_LONG';
      err.status = 400;
      throw err;
    }
    const extracted = extractClaim(raw);
    if (!extracted) {
      const err = new Error('没有识别到可核查的说法。请尽量输入一句完整的陈述或疑问，例如“隔夜水会致癌，是真的吗？”。');
      err.code = 'NO_CLAIM';
      err.status = 422;
      throw err;
    }
    const claim = extracted.claim;
    const qTokens = tokenize(claim);
    if (!qTokens.length) {
      const err = new Error('文本中的有效语义太少，无法检索证据。请换一种更完整的说法。');
      err.code = 'NO_TOKENS';
      err.status = 422;
      throw err;
    }
    const t1 = process.hrtime.bigint();
    const topic = this.predictTopic(claim);
    const topicBoost = this.config.thresholds.categoryBoost;

    const ranked = this.docs.map((doc) => {
      const s = this.scoreDoc(qTokens, doc);
      let score = s.score;
      if (topic && topic.category === doc.category) score *= (1 + topicBoost);
      return {
        doc,
        score,
        rawScore: s.score,
        coverage: s.coverage,
        matchedTerms: s.matchedTerms
      };
    }).sort((a, b) => b.score - a.score || b.coverage - a.coverage);

    const top = ranked[0];
    const second = ranked[1];
    const s1 = top ? top.score : 0;
    const s2 = second ? second.score : 0;
    const margin = s1 > 0 ? (s1 - s2) / s1 : 0;
    const topCov = top ? top.coverage : 0;
    const secondCov = second ? second.coverage : 0;
    const rawConf = sigmoid(-2.8 + 5.2 * topCov + 0.35 * s1 + 1.5 * margin);
    const confidence = Math.round(Math.min(0.97, Math.max(0, rawConf)) * 1000) / 1000;
    const conflict = !!(second && second.doc.verdict !== top.doc.verdict && s2 >= s1 * this.config.thresholds.conflictRatio && secondCov >= this.config.thresholds.minCoverage);
    const accepted = !!(top && !conflict && topCov >= this.config.thresholds.minCoverage && s1 >= this.config.thresholds.minScore && confidence >= this.config.thresholds.minConfidence);

    let verdict = 'insufficient';
    let explanation = '知识库中暂未找到与这条说法足够接近的权威证据，清源不给出真伪结论。建议查阅主管部门或权威机构的原始发布，或换一种更明确的问法再试。';
    if (accepted) {
      verdict = top.doc.verdict;
      explanation = top.doc.explanation;
    } else if (conflict) {
      explanation = '检索到指向不同结论的证据，且相关程度接近。为避免以偏概全，清源暂不判定，建议人工核对权威来源全文。';
    }

    const evidence = ranked.slice(0, this.config.topK).map((r, i) => ({
      id: r.doc.id,
      claim: r.doc.claim,
      verdict: r.doc.verdict,
      verdictLabel: (VERDICTS[r.doc.verdict] || VERDICTS.insufficient).label,
      category: r.doc.category,
      explanation: r.doc.explanation,
      evidence: r.doc.evidence || [],
      sourceTitle: r.doc.source_title,
      sourceOrg: r.doc.source_org,
      sourceUrl: r.doc.source_url,
      publishDate: r.doc.publish_date,
      score: Math.round(r.score * 100) / 100,
      rawScore: Math.round(r.rawScore * 100) / 100,
      coverage: Math.round(r.coverage * 1000) / 1000,
      rank: i + 1,
      isTop: i === 0 && accepted
    }));

    const topKeywords = [];
    if (top) {
      const normClaim = normalizeText(claim).replace(/\s+/g, '');
      for (const kw of (top.doc.keywords || [])) {
        if (kw && normClaim.includes(normalizeText(kw).replace(/\s+/g, '')) && !topKeywords.includes(kw)) topKeywords.push(kw);
      }
      if (!topKeywords.length) {
        const terms = top.matchedTerms.slice().sort((a, b) => this.idf(b) - this.idf(a)).slice(0, 5);
        topKeywords.push(...terms);
      }
    }

    const risk = this.buildRisk(verdict, raw, accepted);
    const advice = this.buildAdvice(verdict, accepted, risk);
    const verdictMeta = VERDICTS[verdict];
    const end = process.hrtime.bigint();
    const latencyMs = Number(end - started) / 1e6;

    return {
      original: cleanForDisplay(raw),
      claim,
      verdict: verdictMeta.key,
      verdictLabel: verdictMeta.label,
      conclusion: verdictMeta.conclusion,
      tone: verdictMeta.tone,
      accepted,
      conflict,
      confidence,
      confidencePercent: Math.round(confidence * 100),
      margin: Math.round(margin * 1000) / 1000,
      explanation,
      evidence,
      matchedKeywords: topKeywords,
      topMatchedTerms: top ? top.matchedTerms.slice(0, 8) : [],
      topic,
      risk,
      advice,
      diagnostics: {
        topScore: Math.round(s1 * 100) / 100,
        secondScore: Math.round(s2 * 100) / 100,
        topCoverage: Math.round(topCov * 1000) / 1000,
        secondCoverage: Math.round(secondCov * 1000) / 1000,
        threshold: {
          minCoverage: this.config.thresholds.minCoverage,
          minScore: this.config.thresholds.minScore,
          minConfidence: this.config.thresholds.minConfidence
        }
      },
      timing: {
        classifyMs: Math.round(Number(t1 - started) / 1e6 * 1000) / 1000,
        retrieveMs: Math.round(Number(end - t1) / 1e6 * 1000) / 1000,
        totalMs: Math.round(latencyMs * 1000) / 1000
      },
      latencyMs: Math.round(latencyMs * 100) / 100,
      engine: {
        name: this.kb.meta && this.kb.meta.name || '清源事实核查知识库',
        version: this.kb.meta && this.kb.meta.version || '1.0',
        evidenceCount: this.docs.length
      },
      disclaimer: '结果基于本地知识库的检索证据生成，置信度为证据匹配度而非事实概率；不替代专业机构与主管部门的正式结论。'
    };
  }

  stats() {
    const byVerdict = { refuted: 0, supported: 0, misleading: 0 };
    const byCategory = {};
    const orgs = new Set();
    const urls = new Set();
    for (const it of this.items) {
      if (byVerdict[it.verdict] != null) byVerdict[it.verdict]++;
      byCategory[it.category] = (byCategory[it.category] || 0) + 1;
      if (it.source_org) orgs.add(it.source_org.trim());
      if (it.source_url) { try { urls.add(new URL(it.source_url).hostname.replace(/^www\./, '')); } catch (e) {} }
    }
    return {
      name: this.kb.meta && this.kb.meta.name || '清源事实核查知识库',
      version: this.kb.meta && this.kb.meta.version || '1.0',
      curatedAt: this.kb.meta && this.kb.meta.curated_at || '',
      total: this.items.length,
      byVerdict,
      byCategory,
      categoryCount: Object.keys(byCategory).length,
      sourceOrgs: orgs.size,
      sourceDomains: urls.size,
      avgDocTokens: Math.round(this.avgdl * 10) / 10,
      vocabSize: this.df.size,
      topicCvAccuracy: this.topicCvAccuracy == null ? null : Math.round(this.topicCvAccuracy * 1000) / 1000,
      config: this.config
    };
  }
}

function loadEngine(kbPath, config) {
  const fs = require('fs');
  const path = require('path');
  const p = kbPath || path.join(__dirname, '..', 'data', 'factbase.json');
  const kb = JSON.parse(fs.readFileSync(p, 'utf8'));
  return new QingyuanEngine(kb, config);
}

module.exports = {
  QingyuanEngine,
  PlainTextNB,
  loadEngine,
  tokenize,
  normalizeText,
  stripPrompt,
  extractClaim,
  detectSignals,
  VERDICTS,
  DEFAULT_CONFIG
};
