#!/usr/bin/env node
/**
 * dsh-purge-delete 本地安装 / 卸载脚本
 *
 *   node scripts/install.mjs             安装或更新到 DSH 的 profile（默认 desktop）
 *   node scripts/install.mjs --dry-run   只预览改动，不写盘
 *   node scripts/install.mjs --uninstall 卸载（恢复 bundles / 依赖并移除插件副本）
 *   node scripts/install.mjs --profile web
 *
 * 做三件事（安装）：备份 profile 的 package.json → 复制插件到 profile 的 node_modules →
 * 在 package.json 写入依赖与 dsh.profile.bundles。不修改 DSH 安装目录里的任何官方文件。
 * 完成后需完全退出并重启 DSH 才生效（客户端 bundle 不热加载）。
 */
import { cp, readFile, writeFile, rm, stat, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(HERE, '..')
const PKG_NAME = 'dsh-purge-delete'
const COPY_ENTRIES = ['package.json', 'cordis.patch.yml', 'lib', 'README.md']

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const uninstall = argv.includes('--uninstall')
const profileFlag = argv.indexOf('--profile')
const profileName = profileFlag >= 0 && argv[profileFlag + 1] ? argv[profileFlag + 1] : 'desktop'
const dshHome = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh')
const profileDir = path.join(dshHome, 'profiles', profileName)
const manifestPath = path.join(profileDir, 'package.json')
const nodeModulesDir = path.join(profileDir, 'node_modules')
const targetDir = path.join(nodeModulesDir, PKG_NAME)

function fail(message) {
  console.error('[dsh-purge-delete] ' + message)
  process.exit(1)
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

async function main() {
  if (!existsSync(profileDir)) fail(`找不到 profile 目录：${profileDir}（请确认 DSH 已安装并启动过，或用 --profile 指定）`)
  if (!existsSync(manifestPath)) fail(`找不到 profile 清单：${manifestPath}`)

  const manifestText = await readFile(manifestPath, 'utf8')
  let manifest
  try {
    manifest = JSON.parse(manifestText)
  } catch (error) {
    fail(`profile 的 package.json 不是合法 JSON：${error.message}`)
  }

  const deps = manifest.dependencies && typeof manifest.dependencies === 'object' ? { ...manifest.dependencies } : {}
  manifest.dsh = manifest.dsh && typeof manifest.dsh === 'object' ? manifest.dsh : {}
  manifest.dsh.profile = manifest.dsh.profile && typeof manifest.dsh.profile === 'object' ? manifest.dsh.profile : {}
  const bundles = Array.isArray(manifest.dsh.profile.bundles) ? [...manifest.dsh.profile.bundles] : []

  const hasBundle = bundles.includes(PKG_NAME)
  const spec = 'file:' + PKG_DIR.replace(/\\/g, '/')

  if (uninstall) {
    console.log(`[dry-run] ${dryRun ? '将' : ''}卸载 ${PKG_NAME}（profile: ${profileName}）`)
    if (hasBundle) bundles.splice(bundles.indexOf(PKG_NAME), 1)
    delete deps[PKG_NAME]
    manifest.dependencies = deps
    manifest.dsh.profile.bundles = bundles
    if (!dryRun) {
      const backup = `${manifestPath}.bak-${PKG_NAME}-${stamp()}`
      await writeFile(backup, manifestText, 'utf8')
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
      if (existsSync(targetDir)) await rm(targetDir, { recursive: true, force: true })
      console.log(`已卸载。备份：${backup}`)
    }
    console.log('请完全退出并重启 DSH 使改动生效。')
    return
  }

  console.log(`准备安装 ${PKG_NAME} → profile「${profileName}」`)
  console.log(`  来源：${PKG_DIR}`)
  console.log(`  目标：${targetDir}`)
  console.log('将执行：')
  console.log(`  1. 备份 ${manifestPath}`)
  console.log(`  2. 复制 ${COPY_ENTRIES.join(' / ')} 到 profile 的 node_modules/${PKG_NAME}`)
  console.log(`  3. dependencies["${PKG_NAME}"] = "${spec}"`)
  console.log(`  4. dsh.profile.bundles ${hasBundle ? '已包含' : '追加'} "${PKG_NAME}"`)
  if (dryRun) {
    console.log('[dry-run] 未写入任何文件。')
    return
  }

  const backup = `${manifestPath}.bak-${PKG_NAME}-${stamp()}`
  await writeFile(backup, manifestText, 'utf8')

  await mkdir(nodeModulesDir, { recursive: true })
  if (existsSync(targetDir)) await rm(targetDir, { recursive: true, force: true })
  await mkdir(targetDir, { recursive: true })
  for (const entry of COPY_ENTRIES) {
    const from = path.join(PKG_DIR, entry)
    if (!existsSync(from)) fail(`缺少打包文件：${from}`)
    await cp(from, path.join(targetDir, entry), { recursive: true })
  }

  deps[PKG_NAME] = spec
  manifest.dependencies = deps
  if (!hasBundle) bundles.push(PKG_NAME)
  manifest.dsh.profile.bundles = bundles
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  const info = await stat(targetDir)
  console.log(`安装完成（${info.isDirectory() ? '目录已就绪' : '异常'}）。备份：${backup}`)
  console.log('请完全退出并重启 DSH；重启后在会话行「…」/ 工作区行「…」菜单末尾应出现红色「彻底删除会话」/「彻底删除工作区」。')
}

main().catch(error => {
  console.error('[dsh-purge-delete] 安装失败：', error)
  process.exit(1)
})