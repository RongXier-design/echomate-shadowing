/**
 * 一个英文词"难不难"的估计（v2.2，字幕遮盖用）。
 *
 * 遮盖要优先遮难词，而难不难最好的依据是词频。**仓库里没有词频数据**：
 * 离线词典 `dict.db` 只有 word / phonetic / translation 三列——ECDICT 原表里的
 * bnc / frq 排名在构建时只用来筛词条，没有落进库里；重新构建要联网下载原表。
 * 所以这里退到一个不依赖任何数据文件的启发式，分三档：
 *
 *   0  功能词：冠词、代词、介词、连词、助动词、语气词（the / of / don't / yeah）
 *   1  常用词：日常口语里最常见的几百个实词（people / think / good）
 *   2  其余的词——既不是功能词也不在常用词表里，当作难词
 *
 * 同一档里**字母更多的更难**。档位压过长度：`grit` 比 `something` 难。
 *
 * 纯函数、不查库：渲染每一句都要算，走 IPC 去主进程查词典的话，
 * 一百多句的字幕切一次比例就是几百次往返。
 */

/** 功能词：听不清也猜得出来，遮它们练不到东西 */
const FUNCTION_WORDS = new Set(
  `a an the this that these those
   i me my mine myself you your yours yourself yourselves he him his himself she her hers herself
   it its itself we us our ours ourselves they them their theirs themselves
   who whom whose which what when where why how
   am is are was were be been being do does did doing done have has had having
   will would shall should can could may might must ought
   and or but nor so yet if then than because as while although though unless until since whether
   of to in on at by for with from into onto about over under after before between through during
   without within against among around across along behind beyond above below up down out off near
   not no yes yeah yep nope ok okay oh ah uh um hmm hey hi well wow
   there here now just very too also only even still all any some each every both either neither
   one such own same other another more most much many few less least
   gonna wanna gotta kinda sorta ain't can't won't shan't let's`
    .split(/\s+/)
    .filter(Boolean),
)

/** 常用实词：不算功能词，但几乎人人认识 */
const COMMON_WORDS = new Set(
  `people person man men woman women child children kid boy girl friend family mother father
   mom dad parent brother sister son daughter baby guy name
   thing things something anything nothing everything someone anyone everyone nobody everybody somebody
   time day days week month year years today tomorrow yesterday night morning hour minute moment
   way life world work job school home house room place city country state story part
   number lot kind sort bit fact idea problem question answer reason point case side end
   hand head eye face body heart mind word water food money book door car game
   go goes went gone come came get got give gave given take took taken make made
   know knew known think thought see saw seen look want need say said says tell told
   ask use find found feel felt try leave left call keep kept let put seem help talk
   turn start show hear heard play run ran move live believe bring brought happen
   write wrote sit sat stand stood lose lost pay paid meet met learn change lead
   understand understood watch follow stop speak spoke read spend spent grow grew open walk win won
   remember love like consider wait die send sent build built stay fall fell cut reach
   buy bought eat ate sleep mean meant begin began
   good bad great big small little long short new old young high low large early late
   right wrong true real sure hard easy best better different important able free full
   first last next second two three four five six seven eight nine ten hundred thousand million
   really actually maybe always never often sometimes again already ever almost enough
   back away together around later soon quite pretty probably
   please thank thanks sorry hello nice fine happy
   going coming doing getting making looking saying talking trying working thinking
   everything else kind course able whole once twice`
    .split(/\s+/)
    .filter(Boolean),
)

/** 接在撇号后面的缩写尾巴（I'm / they've / she'll / it's）——去掉以后看前半截 */
const CONTRACTION_TAIL = /'(?:s|re|ve|ll|d|m)$/

/**
 * 这个词可能的原形（不查词典，只按拼写规则猜）。
 *
 * 只用来判断"它是不是某个常用词的变形"：`walked` → `walk`、`stories` → `story`、
 * `stopped` → `stop`。猜错的代价很小——多猜出来的形式不在词表里，等于没猜。
 */
function baseForms(word: string): string[] {
  const out = [word]
  const add = (stem: string) => {
    if (stem.length < 2) return
    out.push(stem, `${stem}e`)
    // stopped → stopp → stop
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) out.push(stem.slice(0, -1))
  }

  if (word.endsWith("s'")) out.push(word.slice(0, -2), word.slice(0, -1))
  if (word.endsWith('ies')) out.push(`${word.slice(0, -3)}y`)
  if (word.endsWith('ied')) out.push(`${word.slice(0, -3)}y`)
  if (word.endsWith('es')) add(word.slice(0, -2))
  if (word.endsWith('s')) out.push(word.slice(0, -1))
  if (word.endsWith('ed')) add(word.slice(0, -2))
  if (word.endsWith('ing')) add(word.slice(0, -3))
  if (word.endsWith('ly')) out.push(word.slice(0, -2))
  if (word.endsWith('er')) add(word.slice(0, -2))
  if (word.endsWith('est')) add(word.slice(0, -3))
  return out
}

/** 档位：0 功能词 / 1 常用词 / 2 其余 */
export type DifficultyTier = 0 | 1 | 2

export function difficultyTier(raw: string): DifficultyTier {
  // 弯撇号和直撇号是同一个词
  const word = raw.toLowerCase().replace(/’/g, "'")
  if (FUNCTION_WORDS.has(word)) return 0

  // 纯数字（年份、数量）：听得出来，不算难词
  if (/^\p{N}+$/u.test(word)) return 1

  if (word.includes("'")) {
    // 否定缩写（don't / isn't / wouldn't）前半截全是助动词
    if (word.endsWith("n't")) return 0
    const head = word.replace(CONTRACTION_TAIL, '')
    if (head !== word) {
      if (FUNCTION_WORDS.has(head)) return 0
      return baseForms(head).some((w) => COMMON_WORDS.has(w)) ? 1 : 2
    }
  }

  // 功能词没有需要还原的变形（does / having 都直接列在表里），常用词才猜原形
  return baseForms(word).some((w) => COMMON_WORDS.has(w)) ? 1 : 2
}

/**
 * 难度分，越大越难。只用来**比大小**，数值本身没有含义。
 *
 * 档位 × 100 + 字母数：档位永远压过长度（没有哪个英文词有 100 个字母）。
 * 数的是字母和数字，连字符、撇号不算——`well-known` 不该因为多一个符号就更难。
 */
export function wordDifficulty(word: string): number {
  const letters = word.match(/[\p{L}\p{N}]/gu)?.length ?? 0
  return difficultyTier(word) * 100 + Math.min(letters, 99)
}
