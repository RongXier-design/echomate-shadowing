import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `tests/packaged` 的 testid 守卫（v2-M6 第 1 步，BACKLOG #52）。
 *
 * ── 为什么要这道闸 ──
 * `npm run e2e:packaged` **不在 `npm run verify` 里**（每跑一次都要重新打包，约 3 分钟）。
 * 于是"改了界面、`tests/e2e` 跟着改了、`tests/packaged` 没改"这件事不会被及时发现，
 * 历史上已经发生过两次：
 *   · v1-M7 之前   `features.spec` 拖的是 `shadow-maxWords`，那个旋钮在 v1-M1 就删了
 *                  —— **好几周没人知道**
 *   · v2-M5 第 4 步 徽章收进「更多…」浮层，`caption-source` / `punctuated` 找不到
 *                  —— 从第 4 步一直坏到收尾
 * `features.spec.ts` 文件头上早就写着"改 data-testid 时要记得回来看一眼"的警告，
 * 两次都没挡住。**靠注释提醒不管用，得有东西自动拦。**
 *
 * ── 这一层验什么 ──
 * 纯文本扫描：`tests/packaged/` 里引用到的每个 testid，在 `src/` 里都得找得到。
 * 不启动应用、不打包、不碰数据库，几十毫秒，所以它能待在 `npm test` 里、每次都跑。
 *
 * ── 这一层**验不到**什么（重要，别把它当成 e2e:packaged 的替代品）──
 * 它只能拦住"**testid 没了**"这一类。拦不住"testid 还在、但元素被挪进了浮层
 * 需要先点开才看得到"——v2-M5 那次恰恰是后者（`punctuated` 一直存在）。
 * 真要拦住后者，只有让 `e2e:packaged` 真的跑起来。
 * **这是一道便宜的闸，不是替代。**
 */

const ROOT = resolve(import.meta.dirname, '../..')

/* ───────────────────────── 工具 ───────────────────────── */

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

/**
 * 去掉注释再搜。
 *
 * ⚠️ 这一步不是洁癖，是这道闸**成立的前提**。历史上那个 `maxWords` 今天在
 * `shared/shadow-config.ts` 里还留着三处——全都在注释里讲它当年是干什么的。
 * 不去注释的话，"那个取值还在不在"永远是真，整条用例就变成了空断言。
 *
 * `(^|\s)//` 要求行注释前面是行首或空白，这样 `https://…` 里的双斜杠不会被当成注释。
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/.*$/gm, '$1')
}

const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')

/* ───────────────── 用例侧：tests/packaged 用到了哪些 testid ───────────────── */

/** `getByTestId('x')` 和选择器写法 `[data-testid="x"]`（含字符串里转义过的 `\"`）*/
const USED_PATTERNS = [
  /getByTestId\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\[data-testid=\\?["']([^"'\\]+)\\?["']\]/g,
]

const used = new Map<string, Set<string>>()
for (const file of walk(resolve(ROOT, 'tests/packaged'), ['.ts'])) {
  const src = stripComments(readFileSync(file, 'utf8'))
  for (const re of USED_PATTERNS) {
    for (const m of src.matchAll(re)) {
      const id = m[1]
      if (!used.has(id)) used.set(id, new Set())
      used.get(id)!.add(relative(ROOT, file))
    }
  }
}

/* ───────────────── 源码侧：src/ 里定义了哪些 testid ───────────────── */

/**
 * 两种写法都算"定义"：
 *   · `data-testid="x"` / `data-testid={'x'}` —— 原样写在元素上
 *   · `testId="x"` / `testId={'x'}`           —— 父组件传 prop，子组件才落成 data-testid
 *     （`ShadowControls` 的按钮、`SelfCheck` 的每一行都是这个套路，
 *      `check-db` 就是这么来的）
 */
const DEFINED_PATTERNS = [
  /data-testid=["']([^"']+)["']/g,
  /data-testid=\{\s*['"]([^'"]+)['"]\s*\}/g,
  /\btestId=["']([^"']+)["']/g,
  /\btestId=\{\s*['"]([^'"]+)['"]\s*\}/g,
]

const defined = new Set<string>()
for (const file of walk(resolve(ROOT, 'src'), ['.ts', '.tsx'])) {
  const src = stripComments(readFileSync(file, 'utf8'))
  for (const re of DEFINED_PATTERNS) {
    for (const m of src.matchAll(re)) defined.add(m[1])
  }
}

/* ───────────────── 拼出来的那几个：显式注册表 ───────────────── */

/**
 * 有几个 testid 在源码里**从来不作为一个完整字符串出现**——它们是
 * `` data-testid={`shadow-${key}`} `` 这样拼出来的。扫描看不见，得一条条登记。
 *
 * ⚠️ **为什么不用"前缀放行"**（`shadow-` 开头就算数）：那样拦不住历史上那次。
 * 被删掉的旋钮叫 `shadow-maxWords`，它照样以 `shadow-` 开头、照样绿——
 * 闸装了等于没装。所以这里拆成两半，**两半都得在**：
 *   · `template` 模板还在那个文件里      —— 这种拼法没有被改掉
 *   · `value` 还作为字符串字面量存在     —— 那个具体的旋钮 / 档位 / 标签页没有被删掉
 * 用 `maxWords` 对过账：去注释之后，它在 `src/` 和 `shared/` 里
 * 一处带引号的字面量都没有，这条会当场红。
 *
 * 取值要求**带引号**（`'pauseMs'` 而不是 `config.pauseMs`）是有意的：
 * 旋钮是从 `{ key: 'pauseMs', … }` 这样的清单里渲染出来的，清单没了就是真没了；
 * 而 `data-pause-ms={config.pauseMs}` 那种读属性的地方删了旋钮也还在。
 */
const COMPUTED: Array<{
  prefix: string
  value: string
  templateFile: string
  template: string
  valueFile: string
  /** 判据。缺省是"带引号的字符串字面量"；取值不是字符串时在这里单独给 */
  match?: RegExp
  why: string
}> = [
  {
    prefix: 'tab-',
    value: 'review',
    templateFile: 'src/App.tsx',
    template: 'data-testid={`tab-${t.id}`}',
    valueFile: 'src/App.tsx',
    why: '顶栏分段控件的「复习」标签页',
  },
  {
    prefix: 'tab-',
    value: 'vocab',
    templateFile: 'src/App.tsx',
    template: 'data-testid={`tab-${t.id}`}',
    valueFile: 'src/App.tsx',
    why: '顶栏分段控件的「生词本」标签页（v2.1-M0 的 slimming.spec.ts 用它验"砍掉 react-dom 之后界面还能切页"）',
  },
  {
    prefix: 'tab-',
    value: 'play',
    templateFile: 'src/App.tsx',
    template: 'data-testid={`tab-${t.id}`}',
    valueFile: 'src/App.tsx',
    why: '顶栏分段控件的「学习」标签页（同上，切回来那一下）',
  },
  {
    prefix: 'review-grade-',
    value: 'known',
    templateFile: 'src/pages/ReviewPage.tsx',
    template: 'data-testid={`review-grade-${g}`}',
    valueFile: 'shared/review.ts',
    // 取值来源不在组件里：REVIEW_GRADES 定义在 shared/，组件只是 map 它
    why: '复习评分「认识」，档位来自 shared/review.ts 的 REVIEW_GRADES',
  },
  {
    prefix: 'mask-mode-',
    value: 'all',
    templateFile: 'src/components/MaskControls.tsx',
    template: 'data-testid={`mask-mode-${m}`}',
    valueFile: 'shared/mask-config.ts',
    why: '遮盖模式「始终遮盖」，档位来自 shared/mask-config.ts 的 MASK_MODES',
  },
  {
    prefix: 'mask-ratio-',
    value: '50',
    templateFile: 'src/components/MaskControls.tsx',
    template: 'data-testid={`mask-ratio-${r}`}',
    valueFile: 'shared/mask-config.ts',
    /*
      比例在源码里是**数字**字面量（`MASK_RATIOS = [50, 100]`），没有引号，
      所以缺省那条"带引号"的判据在这里不成立。也不能退成裸搜 `50`——
      那种东西在任何文件里都找得到，等于不验。判据收紧成"它还在
      MASK_RATIOS 这个数组里"，删掉这一档才会红。
    */
    match: /MASK_RATIOS = \[[^\]]*\b50\b/,
    why: '遮盖比例 50%，档位来自 shared/mask-config.ts 的 MASK_RATIOS',
  },
]

const computedIds = new Set(COMPUTED.map((c) => c.prefix + c.value))

/* ───────────────────────── 用例 ───────────────────────── */

describe('tests/packaged 用到的 testid 在源码里都还在', () => {
  /**
   * 先钉住"真的扫到东西了"。
   *
   * 不写这一条的话，上面任何一个正则写错 / 目录改名，都会让 `used` 变成空集合，
   * 而空集合**永远没有缺失项**——下面那条主断言会变成一条绿着的空话。
   * v2-M5 收尾时正好栽过这个（§7C ⑥：两条断言在破坏验证里被发现是空的）。
   * 阈值取得很松，只为挡住"塌成 0"，不为跟着用例数涨。
   */
  it('扫描本身是有效的：两侧都真的扫到了 testid', () => {
    expect(used.size, 'tests/packaged 里一个 testid 都没扫到，八成是正则或目录坏了').toBeGreaterThan(
      20,
    )
    expect(defined.size, 'src/ 里一个 testid 都没扫到，八成是正则或目录坏了').toBeGreaterThan(50)
  })

  it('每个引用到的 testid，都能在 src/ 里找到（拼出来的那几个见注册表）', () => {
    const missing = [...used.keys()]
      .filter((id) => !defined.has(id) && !computedIds.has(id))
      .sort()
      .map((id) => `${id}  ← ${[...used.get(id)!].join(', ')}`)

    expect(
      missing,
      '这些 testid 在 src/ 里找不到了。多半是界面改名 / 删元素时漏改了 tests/packaged——' +
        '它不在 npm run verify 里，不拦住的话要等发版前跑 e2e:packaged 才会发现',
    ).toEqual([])
  })

  describe('拼出来的 testid：模板和取值两半都得在', () => {
    // 标题里先把 id 拼好再传进去：`$prefix$value` 两个变量挨在一起会被 vitest
    // 当成一个属性名，标题会渲染成 undefined——而这正是它变红时要给人看的东西
    const cases = COMPUTED.map((c) => ({ ...c, id: c.prefix + c.value }))

    it.each(cases)('$id（$why）', ({ id, templateFile, template, valueFile, value, match }) => {

      // 注册表自己也要保鲜：这一条还被用着吗？还确实是"拼出来的"吗？
      expect(used.has(id), `注册表里的 ${id} 已经没有任何打包用例在用了，这条该删`).toBe(true)
      expect(
        defined.has(id),
        `${id} 现在在 src/ 里是原样写出来的了，不用再登记——把这条从注册表删掉，自动扫描会接手`,
      ).toBe(false)

      expect(
        stripComments(read(templateFile)),
        `${templateFile} 里拼 ${id} 的那行模板没有了，${id} 可能已经不存在`,
      ).toContain(template)

      const pattern = match ?? new RegExp(`['"]${value}['"]`)
      expect(
        stripComments(read(valueFile)),
        `${valueFile} 里按 ${pattern} 找不到 '${value}'，${id} 这一项多半已经被删掉了` +
          '（历史上 shadow-maxWords 就是这么坏的）',
      ).toMatch(pattern)
    })
  })
})
