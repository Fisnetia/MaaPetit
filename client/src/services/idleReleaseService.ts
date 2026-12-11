import i18n from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import { IDLE_RELEASE_MS, isIdle, isWin32Instance, nextIdleState, type IdleProbe } from '@/utils/idleRelease';
import { loggers } from '@/utils/logger';
import { isTauri } from '@/utils/paths';
import { releaseResourceSafely } from '@/utils/resourceLoadGuard';
import { dailyWindowReserved, queueWindowWork } from './explorationService';
import { maaService } from './maaService';

/**
 * 没有任务时断开游戏窗口。
 *
 * Win32 控制器用 FramePool 截图，连着就会一直开着 Windows 图形捕获，
 * 游戏在显示鼠标的界面（工具轮盘、星球建设等）会因此掉帧。
 * 所以空闲一段时间就销毁实例，后端会一起释放控制器；开始任务时原有流程会重新连接。
 * 常驻辅助、钓鱼工具等用的是各自的实例，不受影响。
 */

const CHECK_INTERVAL_MS = 1_000;

function probeInstance(instanceId: string): IdleProbe | null {
  const state = useAppStore.getState();
  const instance = state.instances.find((item) => item.id === instanceId);
  if (!instance) return null;
  return {
    enabled: state.releaseWindowWhenIdle,
    win32: isWin32Instance(state.projectInterface, state.selectedController[instanceId]),
    connected: state.instanceConnectionStatus[instanceId] === 'Connected',
    running: instance.isRunning,
    reserved: dailyWindowReserved(),
  };
}

async function releaseInstance(instanceId: string): Promise<void> {
  // 排队期间状态可能已变化（例如刚好开始了任务），再确认一次。
  const probe = probeInstance(instanceId);
  if (!probe || !isIdle(probe)) return;
  try {
    await releaseResourceSafely(instanceId, (id) => maaService.destroyInstance(id));
  } catch (err) {
    loggers.task.warn('空闲断开游戏窗口失败:', err);
    return;
  }
  const state = useAppStore.getState();
  state.setInstanceConnectionStatus(instanceId, 'Disconnected');
  state.setInstanceResourceLoaded(instanceId, false);
  state.addLog(instanceId, {
    type: 'info',
    message: i18n.t('controller.idleReleased', { seconds: IDLE_RELEASE_MS / 1000 }),
  });
}

/** 每秒检查一次各实例，空闲满 {@link IDLE_RELEASE_MS} 后断开游戏窗口。返回停止函数。 */
export function monitorIdleRelease(): () => void {
  if (!isTauri()) return () => {};
  const idleSince = new Map<string, number>();
  let pending = false;
  const timer = window.setInterval(() => {
    if (pending) return;
    const now = Date.now();
    const due: string[] = [];
    for (const instance of useAppStore.getState().instances) {
      const probe = probeInstance(instance.id);
      if (!probe) continue;
      const next = nextIdleState(idleSince.get(instance.id), probe, now);
      if (next.idleSince === undefined) idleSince.delete(instance.id);
      else idleSince.set(instance.id, next.idleSince);
      if (next.release) due.push(instance.id);
    }
    if (due.length === 0) return;
    pending = true;
    // 和开始任务的预留排同一个队列：要么断开先做完、开始任务再重连，要么任务先预留、断开就放弃。
    void queueWindowWork(async () => {
      for (const id of due) await releaseInstance(id);
    }).finally(() => {
      due.forEach((id) => idleSince.delete(id));
      pending = false;
    });
  }, CHECK_INTERVAL_MS);
  return () => window.clearInterval(timer);
}
