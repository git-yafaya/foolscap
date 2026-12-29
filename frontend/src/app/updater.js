// 本模块负责应用自动更新流程：检查新版本、记住跳过版本、落盘草稿并拉起安装程序。
import { getBuiltInRelease, isNewerVersion } from '../core/changelog.js'

const FALLBACK_VERSION = '0.8.0'
const STARTUP_CHECK_DELAY = 2500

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
export function createUpdater({ platform, preferences, drafts, confirm, promptUpdate, notify, startupDelay = STARTUP_CHECK_DELAY }) {
  let busy = false

  /** 执行一次版本检查；manual 为 true 时提示已是最新并向上抛出错误，后台检查则静默忽略网络异常。 */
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
        if (manual) throw error
        return false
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
      await drafts.flush({ forceOnce: true })
      try {
        const started = await platform.downloadAndApplyUpdate(info)
        if (started) {
          await platform.confirmClose()
          return true
        }
        if (preferences.get('restoreSession') === false) await drafts.cleanup?.()
        notify('已取消安装更新。')
        return false
      } catch (error) {
        if (preferences.get('restoreSession') === false) await drafts.cleanup?.()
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
