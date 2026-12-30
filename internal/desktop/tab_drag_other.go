//go:build !windows

// 本文件为非 Windows 平台提供标签页脱离拖拽幽灵窗口与跨窗口停靠绑定的安全占位实现。
package desktop

type tabDragSession struct{}

// StartTabDrag 在非 Windows 平台上不启用原生幽灵标签窗口。
func (a *App) StartTabDrag(_ TabDragStart) error {
	return nil
}

// SetTabDragDetached 在非 Windows 平台上返回无跨窗口目标。
func (a *App) SetTabDragDetached(_ bool) (*TabDragTarget, error) {
	return &TabDragTarget{HasTarget: false}, nil
}

// EndTabDrag 在非 Windows 平台上返回无操作结果。
func (a *App) EndTabDrag(_ TabDragEndRequest) (*TabDragEndResult, error) {
	return &TabDragEndResult{Action: tabDragActionNone}, nil
}

func (a *App) initTabDragWindow()     {}
func (a *App) syncWindowTabModeProp() {}
func (a *App) markWindowClosing()     {}
func (a *App) shutdownTabDragWindow() {}
