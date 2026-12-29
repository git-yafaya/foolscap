# 本文件提供稿纸卸载向导的确认选项页、运行实例互斥体检测、卸载注册表元数据与用户数据按需清理。

!ifndef FOOLSCAP_UNINSTALL_PAGES_INCLUDED
!define FOOLSCAP_UNINSTALL_PAGES_INCLUDED

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

# Wails v2 在 Windows 下按 "wails-app-" + UniqueId + "sim"（sim 前无连字符）创建命名互斥体
!define FOOLSCAP_SINGLE_INSTANCE_MUTEX "wails-app-foolscap-d8e1a9b2-7c4e-4f2a-9b5a-1c3d5e7f9a0bsim"
!define FOOLSCAP_MUTEX_SYNCHRONIZE     0x00100000
!define FOOLSCAP_ERROR_ACCESS_DENIED   5
!define FOOLSCAP_UNINST_ERR_RUNNING    2
!define FOOLSCAP_NSD_INNER_DIALOG      1018
!define FOOLSCAP_APPDATA_DIR           "Foolscap"

# 声明卸载向导页面，须在 MUI_LANGUAGE 之前插入
!macro FOOLSCAP_UNPAGES
    UninstPage custom un.FoolscapConfirmPageCreate un.FoolscapConfirmPageLeave
    !insertmacro MUI_UNPAGE_INSTFILES
    !insertmacro MUI_UNPAGE_FINISH
!macroend

# 提供卸载多语言文案、运行检测与自定义确认页函数，须在 MUI_LANGUAGE "English" 之后插入
!macro FOOLSCAP_UNINSTALL_SUPPORT
    Var FoolscapPurgeUserData
    Var FoolscapPurgeCheckbox

    LangString FOOLSCAP_UNINST_HEADER_TITLE ${LANG_SIMPCHINESE} "卸载${INFO_PRODUCTNAME}"
    LangString FOOLSCAP_UNINST_HEADER_TITLE ${LANG_ENGLISH} "Uninstall Foolscap"

    LangString FOOLSCAP_UNINST_HEADER_SUBTITLE ${LANG_SIMPCHINESE} "从本机移除${INFO_PRODUCTNAME}程序文件。"
    LangString FOOLSCAP_UNINST_HEADER_SUBTITLE ${LANG_ENGLISH} "Remove Foolscap program files from this computer."

    LangString FOOLSCAP_UNINST_LEAD ${LANG_SIMPCHINESE} "将从以下位置移除${INFO_PRODUCTNAME}程序文件、快捷方式与“打开方式”菜单项。"
    LangString FOOLSCAP_UNINST_LEAD ${LANG_ENGLISH} "Foolscap program files, shortcuts, and Open With menu entries will be removed from the following folder."

    LangString FOOLSCAP_UNINST_DIR_LABEL ${LANG_SIMPCHINESE} "安装位置："
    LangString FOOLSCAP_UNINST_DIR_LABEL ${LANG_ENGLISH} "Installation folder:"

    LangString FOOLSCAP_UNINST_PURGE_CHECKBOX ${LANG_SIMPCHINESE} "同时删除未保存草稿、个人偏好与缓存数据（%AppData%\Foolscap）"
    LangString FOOLSCAP_UNINST_PURGE_CHECKBOX ${LANG_ENGLISH} "Also delete unsaved drafts, preferences, and cache data (%AppData%\Foolscap)"

    LangString FOOLSCAP_UNINST_APP_RUNNING ${LANG_SIMPCHINESE} "${INFO_PRODUCTNAME}正在运行。请先关闭${INFO_PRODUCTNAME}以保存草稿，再点击“重试”继续卸载。"
    LangString FOOLSCAP_UNINST_APP_RUNNING ${LANG_ENGLISH} "Foolscap is currently running. Close Foolscap first so unsaved drafts can be saved, then click Retry to continue."

    # 检测稿纸单实例互斥体，存在时提示用户先关闭应用以确保未保存草稿正常落盘
    Function un.FoolscapEnsureAppClosed
        Push $0
        Push $1

        ${Do}
            StrCpy $0 0
            System::Call 'kernel32::OpenMutexW(i ${FOOLSCAP_MUTEX_SYNCHRONIZE}, i 0, w "${FOOLSCAP_SINGLE_INSTANCE_MUTEX}") p.r0 ?e'
            Pop $1

            ${If} $0 P<> 0
                # 立即释放句柄，避免卸载程序自身持有互斥体导致用户关闭稿纸后重试仍被判定为运行中
                System::Call 'kernel32::CloseHandle(p r0)'
            ${ElseIf} $1 != ${FOOLSCAP_ERROR_ACCESS_DENIED}
                ${ExitDo}
            ${EndIf}

            ${If} ${Silent}
                Pop $1
                Pop $0
                SetErrorLevel ${FOOLSCAP_UNINST_ERR_RUNNING}
                Abort
            ${EndIf}

            MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(FOOLSCAP_UNINST_APP_RUNNING)" IDRETRY foolscap_uninst_retry
            Pop $1
            Pop $0
            Abort

            foolscap_uninst_retry:
        ${Loop}

        Pop $1
        Pop $0
    FunctionEnd

    # 初始化默认保留用户数据状态，解析 /PURGE 参数并在启动卸载界面前检查运行实例
    Function un.onInit
        StrCpy $FoolscapPurgeUserData "0"

        Push $0
        Push $1
        ${GetParameters} $0
        ClearErrors
        ${GetOptions} "$0" "/PURGE" $1
        ${IfNot} ${Errors}
            StrCpy $FoolscapPurgeUserData "1"
        ${EndIf}
        Pop $1
        Pop $0

        Call un.FoolscapEnsureAppClosed
    FunctionEnd

    # 创建卸载确认与数据清理选项页，数据清理复选框默认不勾选以保护用户草稿
    Function un.FoolscapConfirmPageCreate
        !insertmacro MUI_HEADER_TEXT "$(FOOLSCAP_UNINST_HEADER_TITLE)" "$(FOOLSCAP_UNINST_HEADER_SUBTITLE)"

        Push $0
        Push $1

        nsDialogs::Create ${FOOLSCAP_NSD_INNER_DIALOG}
        Pop $0
        ${If} $0 == error
            Pop $1
            Pop $0
            Abort
        ${EndIf}

        ${NSD_CreateLabel} 0 0 100% 20u "$(FOOLSCAP_UNINST_LEAD)"
        Pop $1

        ${NSD_CreateLabel} 0 26u 100% 10u "$(FOOLSCAP_UNINST_DIR_LABEL)"
        Pop $1

        # 使用不占 Tab 焦点的只读文本框展示路径，既避免 & 字符被当作助记符，也避免初始蓝色全选高亮
        nsDialogs::CreateControl EDIT ${DEFAULT_STYLES}|${ES_AUTOHSCROLL}|${ES_READONLY} ${WS_EX_WINDOWEDGE}|${WS_EX_CLIENTEDGE} 0 38u 100% 13u "$INSTDIR"
        Pop $1

        ${NSD_CreateCheckBox} 0 62u 100% 20u "$(FOOLSCAP_UNINST_PURGE_CHECKBOX)"
        Pop $FoolscapPurgeCheckbox
        ${If} $FoolscapPurgeUserData == "1"
            ${NSD_Check} $FoolscapPurgeCheckbox
        ${Else}
            ${NSD_Uncheck} $FoolscapPurgeCheckbox
        ${EndIf}

        nsDialogs::Show

        Pop $1
        Pop $0
    FunctionEnd

    # 记录用户勾选状态，并在真正开始删除文件前再次确认稿纸未在后台启动
    Function un.FoolscapConfirmPageLeave
        Push $0

        ${NSD_GetState} $FoolscapPurgeCheckbox $0
        ${If} $0 == ${BST_CHECKED}
            StrCpy $FoolscapPurgeUserData "1"
        ${Else}
            StrCpy $FoolscapPurgeUserData "0"
        ${EndIf}

        Pop $0

        Call un.FoolscapEnsureAppClosed
    FunctionEnd
!macroend

# 补充写入系统“已安装的应用”所需的安装位置与禁用修改/修复按钮元数据
!macro FOOLSCAP_WRITE_UNINSTALL_METADATA
    SetRegView 64
    !ifdef WAILS_INSTALL_SCOPE
      !if "${WAILS_INSTALL_SCOPE}" == "user"
        WriteRegStr   HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
        WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
        WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
      !else
        WriteRegStr   HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
      !endif
    !else
        WriteRegStr   HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
    !endif
!macroend

# 仅在用户勾选清理或显式传入 /PURGE 时，切回当前用户上下文删除草稿偏好与 WebView2 缓存目录
!macro FOOLSCAP_UNINSTALL_USERDATA
    ${If} $FoolscapPurgeUserData == "1"
        SetShellVarContext current
        ${If} "$APPDATA" != ""
            RMDir /r "$APPDATA\${FOOLSCAP_APPDATA_DIR}"
            RMDir /r "$APPDATA\${PRODUCT_EXECUTABLE}"
        ${EndIf}
        !insertmacro wails.setShellContext
    ${EndIf}
!macroend

!endif
