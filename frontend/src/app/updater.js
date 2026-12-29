// 本模块负责应用自动更新流程：检查新版本、记住跳过版本、落盘草稿并拉起安装程序。
import { getBuiltInRelease, isNewerVersion } from '../core/changelog.js'

const FALLBACK_VERSION = '0.8.1'
const STARTUP_CHECK_DELAY = 2500
const RELEASES_PAGE_URL = 'https://github.com/git-yafaya/foolscap/releases/latest'

const cleanVersion = (version) => String(version ?? '').trim().replace(/^v/i, '')

/**
 * 判断本次启动是否为版本升级，并返回升级前的旧版本号。
 * 优先级：已保存的 lastSeenVersion -> 安装程序记录的 PreviousVersion -> 已有旧版偏好文件的内置上一版。
 */
export function resolveUpgradeFromVersion({ currentVersion, lastSeenVersion = '', previousVersion = '', hasSaved = false }) {
  const current = cleanVersion(currentVersion)
  const prev = cleanVersion(lastSeenVersion)
  const regPrev = cleanVersion(previousVersion)
  if (!current) return ''
  if (prev) return isNewerVersion(prev, current) ? prev : ''
  if (regPrev && isNewerVersion(regPrev, current)) return regPrev
  if (hasSaved) return getBuiltInRelease(current).fromVersion || '0.2.0'
  return ''
}

/** 创建更新协调器；界面与系统能力均由外部注入，保持模块不直接依赖视图层。 */
export function createUpdater({ platform, preferences, drafts, annotations, confirm, promptUpdate, notify, startupDelay = STARTUP_CHECK_DELAY }) {
  let busy = false

  /** 在手动更新或下载失败时向用户提供“前往下载页面”回退入口；无打开外链能力时返回 false 交由调用方抛错。 */
  async function offerManualDownloadPage(title, error) {
    if (typeof confirm !== 'function' || typeof platform.openLink !== 'function') return false
    const detail = error?.message || '无法连接更新服务器，请检查网络或代理设置。'
    const choice = await confirm({
      title,
      message: `${detail}\n\n也可以直接前往发布页面手动下载最新版本。`,
      actions: [
        { id: 'close', label: '关闭' },
        { id: 'download-page', label: '前往下载页面', kind: 'primary' },
      ],
    })
    if (choice === 'download-page') await platform.openLink(RELEASES_PAGE_URL)
    return true
  }

  /** 执行一次版本检查；manual 为 true 时提示已是最新并给出下载入口或抛错，后台检查则静默忽略网络异常。 */
  async function checkNow({ manual = false } = {}) {
    if (!platform.canUpdate?.()) {
      if (manual) notify('当前环境不支持自动更新。')
      return false
    }
    if (busy) {
      if (manual) notify('正在检查或下载更新，请稍候。')
      return false
    }
    busy = true
    try {
      let info
      try {
        info = await platform.checkForUpdate()
      } catch (error) {
        if (!manual) return false
        if (await offerManualDownloadPage('检查更新失败', error)) return false
        throw error
      }

      if (!info?.hasUpdate) {
        if (manual) notify(`当前已是最新版本（v${cleanVersion(info?.currentVersion) || FALLBACK_VERSION}）。`)
        return false
      }

      const latest = cleanVersion(info.latestVersion)
      if (!manual && latest && latest === cleanVersion(preferences.get('skippedVersion'))) return false

      const choice = promptUpdate
        ? await promptUpdate(info)
        : await confirm({
            title: `发现新版本 v${latest}`,
            message: '更新前会自动保留当前未保存的草稿，安装完成后自动重新打开。',
            actions: [
              { id: 'cancel', label: '稍后' },
              { id: 'skip', label: '跳过此版' },
              { id: 'update', label: '立即更新', kind: 'primary' },
            ],
          })

      if (choice === 'skip') {
        if (latest) preferences.set('skippedVersion', latest)
        return false
      }
      if (choice !== 'update') return false

      notify(`正在下载更新 v${latest}…`)
      // 即使关闭了“恢复上次会话”，应用内更新重启期间也强制保存一次性快照以防内容丢失。
      try {
        await annotations?.flush?.()
        const preFlushed = await drafts.flush({ forceOnce: true })
        if (preFlushed === false || drafts.atRisk) {
          notify('草稿无法自动保存，已取消本次更新退出，请先手动保存文件。')
          return false
        }
      } catch (error) {
        notify(error?.message || '草稿保存失败，已取消本次更新退出，请先手动保存文件。')
        return false
      }
      try {
        const started = await platform.downloadAndApplyUpdate(info)
        if (started) {
          // 下载期间用户可能继续输入，退出前再次落盘草稿与红笔标注，保存失败时拒绝退出以防丢稿。
          try {
            await annotations?.flush?.()
            const postFlushed = await drafts.flush({ forceOnce: true })
            if (postFlushed === false || drafts.atRisk) {
              notify('更新已准备就绪，但草稿保存失败，已保持窗口打开。请先手动保存文件后再退出。')
              return false
            }
          } catch (error) {
            notify(error?.message || '更新已准备就绪，但草稿保存失败，已保持窗口打开。请先手动保存文件后再退出。')
            return false
          }
          await platform.confirmClose()
          return true
        }
        if (!drafts.isSecondary && preferences.get('restoreSession') === false) await drafts.cleanup?.()
        notify('已取消安装更新。')
        return false
      } catch (error) {
        if (!drafts.isSecondary && preferences.get('restoreSession') === false) await drafts.cleanup?.()
        if (await offerManualDownloadPage('下载更新失败', error)) return false
        if (manual) throw error
        notify(error?.message || '下载更新失败，请稍后重试。')
        return false
      }
    } finally {
      busy = false
    }
  }

  /** 启动后延迟发起一次静默更新检查；关闭自动检查或不支持更新时不安排。 */
  function scheduleStartupCheck() {
    if (!platform.canUpdate?.() || !preferences.get('autoCheckUpdates')) return null
    return setTimeout(() => {
      if (!preferences.get('autoCheckUpdates')) return
      void checkNow({ manual: false })
    }, startupDelay)
  }

  return { checkNow, scheduleStartupCheck }
}
