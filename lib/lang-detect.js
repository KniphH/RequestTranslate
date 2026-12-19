/* 源语言识别（文本筛选 + 自动切换第二语言共用）
 *
 * 普通脚本：content script / options 预览 / background / popup 都能加载或 import。
 * 思路参考简约翻译的 detectFast 与划词翻译的源语言识别：
 *   1. 先按文字特征同步粗判（假名→日、谚文→韩、西里尔→俄/乌、汉字→中文等）；
 *   2. 拉丁语系用常见词 + 特征变音符号计分区分；
 *   3. 粗判不出来时再问浏览器内置 CLD（chrome.i18n.detectLanguage），
 *      带超时与缓存；识别不可靠不拦截、不切换，宁可保守。
 */
var RTLangDetect = (function () {
  'use strict';

  const SIMP_CHARS = new Set(
    '国华门车东发风见机体为还这各个样时经长运边开来后别问应当设过对给现进们动两从远义学话谁网达问题单数业农产说认选图译页简爱听读写关系统计质变总种类让帮带务区医卖场价买贵钱银谢测试没爱'.split('')
  );
  const TRAD_CHARS = new Set(
    '國華門車東發風見機體為還這各個樣時經長運邊開來後別問應當設過對給現進們動兩從遠義學話誰網達問題單數業農產說認選圖譯頁簡愛聽讀寫關系統計質變總種類讓幫帶務區醫賣場價買貴錢銀謝測試沒愛'.split('')
  );

  /* 拉丁语系常见词表（全部小写；按整词匹配，避免 "la" 之类子串误伤）。 */
  const LATIN_WORDS = {
    EN: `the and is are of to in that it you for with on this be as at or by from have has not but was were they we he she his her their what which who will would can could should hello world good morning thank thanks please yes no how why where when do does did my your our over`.trim().split(/\s+/),
    FR: `le la les de des du et un une est que qui pour dans pas sur avec ce cette ces il elle ils elles je tu vous nous suis es sommes sont mais ou où donc très bien merci bonjour bonsoir salut monde comment allez tout tous toute faire voir content heureux oui non au aux mon ma mes ton ta tes son sa ses notre votre leur aussi encore plus moins comme pourquoi quand aujourd hui`.trim().split(/\s+/),
    DE: `der die das den dem des ein eine einen einem einer und ist sind bin bist war waren nicht kein keine mit auf ich du er sie es wir ihr mein dein unser diese dieser dieses im am an von vom zu zum zur für hat haben hatte aber oder auch noch schon sehr wie was wer wo warum wann bitte danke hallo guten morgen willkommen welt heute gut ja nein deutsch deutsche deutscher`.trim().split(/\s+/),
    ES: `el la los las un una unos unas de del que y en por para con sin no sí es son soy eres somos está están estoy este esta estos estas ese esa mi mis tu tus su sus nuestro pero más como cuando donde porque muy bien gracias hola buenos buenas días tardes noches mundo cómo estás qué quién dónde cuándo también solo todo todos tengo tienes tiene hacer ver`.trim().split(/\s+/),
    PT: `o a os as um uma uns umas de do da dos das que e em no na nos nas por para com sem não sim é são sou és somos está estão estou este esta estes estas isso isto meu minha meus minhas teu tua seu sua nosso mas mais como quando onde porque muito bem obrigado obrigada olá bom boa dia tarde noite mundo tudo você vocês eu tu ele ela nós eles elas também só todo toda tenho tem fazer ver`.trim().split(/\s+/),
    IT: `il lo la i gli le un uno una di del della dei delle che e in nel nella con senza non sì è sono sei siamo siete questo questa questi queste quello quella mio mia tuo tua suo sua nostro ma più come quando dove perché molto bene grazie ciao buongiorno buonasera buonanotte salve mondo tutto tutti oggi domani stai sta sto abbiamo hanno ho hai ha fare vedere`.trim().split(/\s+/),
    ID: `yang dan di ke dari ini itu dengan untuk tidak tak ada saya aku kamu anda kita kami mereka dia akan sudah belum bisa dapat pada dalam oleh karena tetapi tapi atau juga sangat baik selamat pagi siang sore malam terima kasih halo apa siapa bagaimana mengapa dimana kapan dunia bahasa indonesia ya`.trim().split(/\s+/),
    TR: `ve bir bu şu o da de için ile çok daha ne kim nasıl neden nerede zaman olarak var yok değil ben sen biz siz onlar benim senin onun bizim sizin merhaba günaydın teşekkür ederim lütfen evet hayır tamam iyi güzel dünya bugün yarın türkçe türkiye nasılsın iyiyim`.trim().split(/\s+/),
    NL: `de het een en van in op te dat die dit deze ik jij je hij zij wij jullie zijn ben bent is niet geen met voor aan bij uit naar over door om als dan maar of ook nog al heel erg goed slecht dank bedankt hallo goedemorgen goedemiddag goedenavond welkom wereld vandaag morgen ja nee wat wie waar waarom wanneer hoe mijn jouw ons hun`.trim().split(/\s+/),
    PL: `i w na z do nie że się jest są to ten ta te jak co kto gdzie kiedy dlaczego ale lub czy dla przez od po pod nad za przed bez bardzo dobrze źle dzień dobry cześć witaj świecie dziękuję proszę tak świat dzisiaj jutro polska polski jestem jesteś jesteśmy mam masz ma mieć widzieć`.trim().split(/\s+/),
    CS: `a v ve na se s z do je jsou jsem jsi jsme jste že to ten tato toto jako ale nebo pro přes od po pod nad za před bez velmi dobře den dobrý ahoj světe děkuji prosím ano ne co kdo kde kdy proč jak jaký který svět dnes zítra česko český čeština mám máš má mít vidět být`.trim().split(/\s+/),
    SV: `och att det som en ett är jag du han hon vi ni de dom inte på med för av till från om men så också mycket bra dålig tack hej välkommen god morgon dag kväll natt värld världen idag imorgon ja nej vad vem var varför när hur min din vår deras har hade vara kan ska vill se`.trim().split(/\s+/),
    NB: `og å at det som en et ei er jeg du han hun vi dere de ikke på med for av til fra om men også veldig bra dårlig takk hei velkommen god morgen dag kveld natt verden i dag morgen ja nei hva hvem hvor hvorfor når hvordan min din vår deres har hadde være kan skal vil se norsk norge`.trim().split(/\s+/),
    DA: `og at det som en et er jeg du han hun vi de ikke på med for af til fra om men også meget god dårlig tak hej velkommen godmorgen dag aften nat verden i dag morgen ja nej hvad hvem hvor hvorfor hvornår hvordan min din vores deres har havde være kan skal vil se dansk danmark`.trim().split(/\s+/),
    FI: `ja on ei se että hän minä sinä me te he olla oli ovat olen olet olemme olette kanssa ilman mutta tai myös hyvin huono kiitos hei terve hyvää päivää huomenta iltaa yötä maailma tänään huomenna kyllä mitä kuka missä milloin miksi miten minun sinun meidän teidän heidän suomi suomalainen`.trim().split(/\s+/),
    HU: `és a az hogy nem is van volt egy ez meg de csak már még mint vagy igen szia helló köszönöm szépen jó napot reggelt estét világ ma holnap mi ki hol mikor miért hogyan én te ő ti ők engem téged neki nekünk nektek nekik vagyok vagyunk vagytok vannak magyar magyarország`.trim().split(/\s+/),
    RO: `și în de la cu pe nu este sunt ești suntem sunteți că un o niște din pentru care dar mai ca să am ai are avem aveți au bună ziua seara noaptea mulțumesc te rog da ce cine unde când cum foarte bine rău lume astăzi mâine română românia eu tu el ea noi voi ei ele acest această meu mea tău ta său sa`.trim().split(/\s+/),
    VI: `và là của có không được cho một những các với trong để khi từ đến này đó tôi bạn anh chị em chúng họ rất lắm nhiều ít tốt xấu xin chào cảm ơn thế giới hôm nay ngày mai tối sáng chiều vâng dạ gì ai đâu sao như nào tiếng việt`.trim().split(/\s+/)
  };
  const LATIN_WORD_SETS = Object.fromEntries(
    Object.entries(LATIN_WORDS).map(([code, words]) => [code, new Set(words)])
  );
  /* 单出现一次就很有辨识度的词（问候/感谢/语言名），命中按两分算。 */
  const LATIN_STRONG = {
    EN: new Set('hello world thanks please english'.split(/\s+/)),
    FR: new Set('bonjour bonsoir salut merci français française'.split(/\s+/)),
    DE: new Set('hallo danke bitte willkommen deutsch deutsche deutscher'.split(/\s+/)),
    ES: new Set('hola gracias español española buenos buenas'.split(/\s+/)),
    PT: new Set('olá obrigado obrigada português portuguesa bom boa'.split(/\s+/)),
    IT: new Set('ciao buongiorno buonasera buonanotte grazie italiano'.split(/\s+/)),
    ID: new Set('halo selamat terima kasih indonesia'.split(/\s+/)),
    TR: new Set('merhaba günaydın teşekkür lütfen türkçe türkiye nasılsın'.split(/\s+/)),
    NL: new Set('goedemorgen goedemiddag goedenavond welkom bedankt nederlands'.split(/\s+/)),
    PL: new Set('cześć witaj dziękuję proszę dobry dzień polska polski'.split(/\s+/)),
    CS: new Set('ahoj světe děkuji prosím dobře česko český čeština'.split(/\s+/)),
    SV: new Set('välkommen tack svenska'.split(/\s+/)),
    NB: new Set('velkommen takk norsk norge'.split(/\s+/)),
    DA: new Set('godmorgen dansk danmark'.split(/\s+/)),
    FI: new Set('kiitos terve suomi suomalainen hyvää päivää huomenta'.split(/\s+/)),
    HU: new Set('szia helló köszönöm szépen magyar magyarország'.split(/\s+/)),
    RO: new Set('bună mulțumesc română românia'.split(/\s+/)),
    VI: new Set('xin chào cảm ơn việt giới thế'.split(/\s+/))
  };
  const LATIN_HINTS = {
    VI: 'ăâđêôơưàáạảãằắặẳẵầấậẩẫèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ',
    TR: 'ğış',
    PL: 'ąćęłńśźż',
    CS: 'čďěňřšťůž',
    RO: 'ăâîșțşţ',
    HU: 'őű',
    DE: 'äöüß',
    ES: 'ñ¿¡',
    FR: 'çœÿëï',
    PT: 'ãõ',
    IT: 'ìò'
  };

  const DETECT_CACHE = new Map();
  const DETECT_CACHE_MAX = 100;
  const DETECT_TIMEOUT_MS = 150;
  const DETECT_SAMPLE_LEN = 300;

  function countMatches(text, re) {
    const m = text.match(re);
    return m ? m.length : 0;
  }

  function listWords(text) {
    const tokens = text.toLowerCase().match(/\p{L}+/gu);
    return tokens ? [...new Set(tokens)] : [];
  }

  function detectLatinLang(text) {
    const lower = text.toLowerCase();
    const words = listWords(text);
    if (!words.length) return '';
    let best = '';
    let bestScore = 0;
    let secondScore = 0;
    for (const [code, set] of Object.entries(LATIN_WORD_SETS)) {
      let score = 0;
      const strong = LATIN_STRONG[code];
      for (const word of words) {
        if (!set.has(word)) continue;
        score += strong && strong.has(word) ? 2 : 1;
      }
      const hints = LATIN_HINTS[code];
      if (hints) {
        let hit = 0;
        for (const ch of hints) if (lower.includes(ch)) hit += 1;
        score += Math.min(2, hit);
      }
      if (score > bestScore) {
        secondScore = bestScore;
        bestScore = score;
        best = code;
      } else if (score > secondScore) {
        secondScore = score;
      }
    }
    return bestScore >= 2 && bestScore > secondScore ? best : '';
  }

  /** 同步粗判：能确定就返回语言代码；拉丁短句/未知文本返回空串交给浏览器 CLD。 */
  function quickDetectLang(text) {
    const raw = String(text == null ? '' : text);
    if (!raw.trim()) return '';
    const han = countMatches(raw, /\p{Script=Han}/gu);
    const kana = countMatches(raw, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
    const hangul = countMatches(raw, /\p{Script=Hangul}/gu);
    const thai = countMatches(raw, /\p{Script=Thai}/gu);
    const greek = countMatches(raw, /\p{Script=Greek}/gu);
    const arabic = countMatches(raw, /\p{Script=Arabic}/gu);
    const cyrillic = countMatches(raw, /\p{Script=Cyrillic}/gu);
    if (kana > 0) return 'JA';
    if (hangul > 0) return 'KO';
    if (thai > 0) return 'TH';
    if (greek > 0) return 'EL';
    if (arabic > 0) return 'AR';
    if (cyrillic > 0) return /[ІіЇїЄєҐґ]/.test(raw) ? 'UK' : 'RU';
    if (han > 0) {
      let simp = 0;
      let trad = 0;
      for (const ch of raw) {
        if (TRAD_CHARS.has(ch)) trad += 1;
        else if (SIMP_CHARS.has(ch)) simp += 1;
      }
      if (trad > simp) return 'ZH-HANT';
      if (simp > trad) return 'ZH-HANS';
      return 'ZH';
    }
    if (/\p{Script=Latin}/u.test(raw)) return detectLatinLang(raw);
    return '';
  }

  function normalizeLang(code) {
    const raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw) return '';
    const base = raw.split('-')[0];
    if (base === 'zh') {
      if (raw.includes('hant') || raw.includes('-tw') || raw.includes('-hk') || raw.includes('-mo')) return 'ZH-HANT';
      if (raw.includes('hans') || raw.includes('-cn') || raw.includes('-sg')) return 'ZH-HANS';
      return 'ZH';
    }
    const map = {
      en: 'EN', ja: 'JA', ko: 'KO', fr: 'FR', de: 'DE', es: 'ES', pt: 'PT', it: 'IT',
      ru: 'RU', ar: 'AR', th: 'TH', vi: 'VI', id: 'ID', in: 'ID', tr: 'TR', nl: 'NL',
      pl: 'PL', uk: 'UK', cs: 'CS', sv: 'SV', no: 'NB', nb: 'NB', da: 'DA', fi: 'FI',
      el: 'EL', hu: 'HU', ro: 'RO'
    };
    return map[base] || '';
  }

  function isLatinLang(code) {
    return Boolean(LATIN_WORD_SETS[String(code || '').toUpperCase()]);
  }

  /** 检测到的语言是否落在用户勾选的忽略列表里（ZH 表示简繁无法区分的汉字文本）。 */
  function matchesLang(detected, selected) {
    const det = String(detected || '').toUpperCase();
    if (!det) return false;
    const list = (Array.isArray(selected) ? selected : [])
      .map((code) => String(code || '').toUpperCase());
    if (det === 'ZH') return list.some((code) => code === 'ZH-HANS' || code === 'ZH-HANT');
    return list.includes(det);
  }

  /** 识别出的源语言是否就是当前目标语言（EN 同时匹配 EN-US/EN-GB 等地区变体）。 */
  function matchesTargetLang(sourceLang, targetLang) {
    const src = String(sourceLang || '').trim().toUpperCase();
    const tgt = String(targetLang || '').trim().toUpperCase();
    if (!src || !tgt) return false;
    if (src.startsWith('ZH') || tgt.startsWith('ZH')) {
      if (!src.startsWith('ZH') || !tgt.startsWith('ZH')) return false;
      if (src === 'ZH') return true;
      return src === tgt;
    }
    return src.split('-')[0] === tgt.split('-')[0];
  }

  /**
   * 选这次真正要翻译成的语言：
   * 源语言 == 目标语言时改用第二语言（默认 EN）；第二语言为 off / 与目标相同则不切换。
   */
  function resolveTargetLang(primaryLang, secondLang, sourceLang) {
    const primary = String(primaryLang || '').trim().toUpperCase();
    const second = String(secondLang || '').trim().toUpperCase();
    if (!primary || !second || second === 'OFF' || second === '不启用') return primary;
    if (!sourceLang || !matchesTargetLang(sourceLang, primary)) return primary;
    if (second === primary) return primary;
    return second;
  }

  /** 浏览器内置 CLD 兜底：仅对粗判不出的文本调用，带 150ms 超时与结果缓存。 */
  function detectLangWithBrowser(text) {
    const sample = String(text || '').slice(0, DETECT_SAMPLE_LEN);
    if (DETECT_CACHE.has(sample)) return Promise.resolve(DETECT_CACHE.get(sample));
    if (typeof chrome === 'undefined' || !chrome.i18n || typeof chrome.i18n.detectLanguage !== 'function') {
      return Promise.resolve('');
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (lang) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (DETECT_CACHE.size >= DETECT_CACHE_MAX) {
          DETECT_CACHE.delete(DETECT_CACHE.keys().next().value);
        }
        DETECT_CACHE.set(sample, lang);
        resolve(lang);
      };
      const timer = setTimeout(() => finish(''), DETECT_TIMEOUT_MS);
      Promise.resolve()
        .then(() => chrome.i18n.detectLanguage(sample))
        .then((res) => {
          let lang = '';
          const top = res && Array.isArray(res.languages) ? res.languages[0] : null;
          if (top && top.language) {
            const code = String(top.language);
            const pct = Number(top.percentage) || 0;
            const isZh = /^zh(?:[-_]|$)/i.test(code);
            /* CLD 对不少短句明明 100% 仍标 isReliable=false；较长且高占比时也采纳。
               短词/低置信度不判，宁可多显示按钮 / 不切换，避免误判。 */
            const trustworthy = res.isReliable || isZh || (sample.trim().length >= 16 && pct >= 85);
            if (trustworthy) lang = normalizeLang(code);
          }
          finish(lang);
        })
        .catch(() => finish(''));
    });
  }

  /** 完整检测：同步粗判优先，判不出再走浏览器 CLD（空/过短文本返回空串）。 */
  async function detectLang(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return '';
    const quick = quickDetectLang(raw);
    if (quick) return quick;
    if (raw.length < 4 || !/\p{L}/u.test(raw)) return '';
    return detectLangWithBrowser(raw);
  }

  return {
    quickDetectLang,
    detectLatinLang,
    normalizeLang,
    isLatinLang,
    matchesLang,
    matchesTargetLang,
    resolveTargetLang,
    detectLangWithBrowser,
    detectLang
  };
})();

if (typeof globalThis !== 'undefined') globalThis.RTLangDetect = RTLangDetect;