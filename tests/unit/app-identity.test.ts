import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 应用身份的守卫（v2-M5 §7.1 第 8 条「改名 EchoMate」的配套；2026-12-13 ADR-9 又改名 Rami，同样只改看得见的名字）。
 *
 * 改名只改"看得见的名字"。**身份不能跟着动**，而这件事很容易在某次
 * "顺手统一一下名字"里被破坏，破坏之后的表现是用户视角的数据丢失：
 *
 *   app.name ──┬─→ userData  ~/Library/Application Support/<app.name>/
 *              │              （shadow.db、llm-key.bin、recordings/）
 *              └─→ 钥匙串      "<app.name> Safe Storage"
 *
 * 而 Electron 取 `app.name` 的顺序是 **package.json 的 productName 优先于 name**。
 * 所以 package.json 里一旦出现 `productName`，上面两样会**同时**改变，表现是
 * 「API key 要重填」+「视频库 / 生词本 / 学习时长 / 录音全没了」——
 * 而代码跑得好好的，一条错误都不报。
 *
 * electron-builder 的 `productName` 是另一回事：它只写进 `CFBundleName`
 * （访达 / Dock / 授权弹窗里的名字），不参与 `app.name`。
 * 2026-10-21 实测确认过：改名后重新打包，`app.asar` 里那份由 electron-builder
 * **重新生成**的 package.json 中没有 `productName`，`name` 仍是原值。
 *
 * ── 这一层验什么，不验什么 ──
 * 这里只认**文件内容**，所以它是全套里最便宜、最早变红的一道闸，
 * 专门盯"有没有人往 package.json 里加 productName"。
 * 真正的运行时行为由另外两条守着：
 *   · 开发版 `tests/e2e/identity.spec.ts`      —— app.getName() / userData 的算法
 *   · 打包版 `tests/packaged/packaging.spec.ts` —— asar 里那份生成出来的
 *     package.json、以及 CFBundleName 确实改成了 Rami
 * 开发版那条验不到 electron-builder 的行为（dev 下根本没有 asar），
 * 所以三条缺一不可。
 */

const ROOT = resolve(import.meta.dirname, '../..')

/** 应用身份。**这两个值不许改**，改了等于把用户的数据换了个家。 */
const APP_NAME = 'youtube-shadow-reading'
const APP_ID = 'com.xixi.shadowreading'
/** 看得见的名字。改名的目标值 */
const PRODUCT_NAME = 'Rami'

const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as Record<
  string,
  unknown
>
const builderYml = readFileSync(resolve(ROOT, 'electron-builder.yml'), 'utf8')

/**
 * yml 只取顶层那两行。
 *
 * 不引 yaml 解析器：仓库的 package.json 里没有这个依赖，能 import 到的那个
 * 是 electron-builder 的传递依赖——为了读两行标量去依赖一个没声明的包不值当
 * （依赖树一变这个文件就直接加载不起来）。
 * `^key:` 锚在行首，保证不会命中 mac: 底下缩进的同名键。
 */
function topLevelScalar(key: string): string | null {
  const m = new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, 'm').exec(builderYml)
  return m ? m[1] : null
}

describe('应用身份不随改名变动', () => {
  it('package.json 的 name 没变', () => {
    expect(pkg.name).toBe(APP_NAME)
  })

  /**
   * 这条是整组里最要紧的一条。
   *
   * 验的是"**这个 key 不存在**"而不是"它的值不等于某某"：写成比较值的话，
   * `productName: youtube-shadow-reading` 这种"看起来没坏"的写法会照样放过去，
   * 而它已经把优先级链接通了——下一个人改一下值，数据就没了。
   */
  it('package.json 里没有 productName（有它 userData 和钥匙串会一起改名）', () => {
    expect(
      Object.hasOwn(pkg, 'productName'),
      'package.json 里出现了 productName。Electron 取 app.name 时它优先于 name，' +
        '于是 userData 目录和钥匙串条目会同时改名，' +
        '表现是「API key 要重填」+「视频库 / 生词本 / 学习时长 / 录音全没了」。' +
        '要改看得见的应用名，改 electron-builder.yml 的 productName。',
    ).toBe(false)
  })

  it('appId 没变（改了 macOS 会当成新应用，麦克风要重新授权）', () => {
    expect(topLevelScalar('appId')).toBe(APP_ID)
  })

  it('electron-builder 的 productName 是 Rami', () => {
    expect(topLevelScalar('productName')).toBe(PRODUCT_NAME)
  })
})

/**
 * 麦克风授权文案（§6.5 + §7.1 第 8 条）。
 *
 * 这段话会原样显示在系统的授权弹窗里。M4 改过一次措辞（"不会保存"→
 * "只在本机处理与保存、不会上传"），因为开了跟读录音之后前者就不成立了；
 * M5 只换掉开头的应用名。**承诺和实际行为不一致比说得含糊严重得多**，
 * 所以这两点分开钉：名字换没换、那句承诺还在不在。
 *
 * 设置页那一处的同款文案由 tests/e2e/recording.spec.ts 的
 * 「隐私文案说清楚了」盯着，两处必须一致。
 */
describe('麦克风授权文案', () => {
  const copy = /^ {4}NSMicrophoneUsageDescription:[ \t]*(.+?)[ \t]*$/m.exec(builderYml)?.[1] ?? ''

  it('开头是新应用名', () => {
    expect(copy.startsWith(`${PRODUCT_NAME} 需要使用麦克风`)).toBe(true)
  })

  it('M4 那句隐私承诺一个字没少', () => {
    expect(copy).toContain('只在本机处理与保存，不会上传')
    // 改名顺手把"不会保存"写回来就等于对用户说了假话
    expect(copy).not.toContain('不会保存')
  })

  /**
   * 说的是现在真的会做的事。v2.2 删掉自动跟读时把"判断你是否跟读完成、自动继续播放"拿掉了；
   * v2.3 自动跟读加回来（可选、默认关），这半句跟着回来，但要说清楚是**开了自动跟读才会**。
   */
  it('说的是现在真的会做的事：跟读时录下这一句；开了「自动跟读」才判断读完没有、自动继续', () => {
    expect(copy).toContain('把这一句录下来')
    expect(copy).toContain('开启「自动跟读」后')
    expect(copy).toContain('自动继续播放')
  })

  /**
   * 只看**值**，注释不算。
   *
   * 文件头那段注释特意留着「影子跟读 → EchoMate」「EchoMate → Rami」，说明历次改名改了什么；
   * 把注释一起禁掉的话，这条就变成"不许记录历史"，而它想拦的是
   * "某个值漏改了"——比如 artifactName 或者 Helper 的名字还挂着旧名。
   */
  it('打包配置的值里不再出现旧名字（注释里的历史记录不算）', () => {
    const values = builderYml
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')

    expect(values, '某个配置值还挂着旧应用名，漏改了').not.toContain('影子跟读')
    expect(values, '某个配置值还挂着旧应用名 EchoMate，漏改了').not.toContain('EchoMate')
  })
})
