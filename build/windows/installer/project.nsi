# 本文件定义稿纸 Windows 安装与卸载包结构、默认磁盘选择、“打开方式”注册及卸载清理流程。

Unicode true

!include "wails_tools.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

# 版本号必须为四段数字
VIProductVersion "${INFO_PRODUCTVERSION}.0"
VIFileVersion    "${INFO_PRODUCTVERSION}.0"

VIAddVersionKey "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey "FileDescription" "${INFO_PRODUCTNAME} 安装程序"
VIAddVersionKey "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey "ProductName"     "${INFO_PRODUCTNAME}"

ManifestDPIAware true

!include "MUI2.nsh"
!include "uninstall_pages.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_UNFINISHPAGE_NOAUTOCLOSE
!define MUI_ABORTWARNING
!define MUI_UNABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro FOOLSCAP_UNPAGES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

!insertmacro FOOLSCAP_UNINSTALL_SUPPORT

# 磁盘检测常量：仅选择非只读且剩余空间不少于 30 MB 的本地固定磁盘（DRIVE_FIXED = 3）
!define FOOLSCAP_DRIVE_LETTER_A        65
!define FOOLSCAP_DRIVE_LETTER_Z        90
!define FOOLSCAP_DRIVE_FIXED           3
!define FOOLSCAP_FILE_READ_ONLY_VOLUME 0x00080000
!define FOOLSCAP_MIN_FREE_BYTES        31457280

Name "${INFO_PRODUCTNAME}"
OutFile "..\..\bin\${INFO_PROJECTNAME}-${ARCH}-installer.exe"
!ifdef WAILS_INSTALL_SCOPE
  !if "${WAILS_INSTALL_SCOPE}" == "user"
    !define FOOLSCAP_DEFAULT_INSTDIR "$LOCALAPPDATA\Programs\${INFO_PRODUCTNAME}"
  !else
    !define FOOLSCAP_DEFAULT_INSTDIR "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
  !endif
!else
  !define FOOLSCAP_DEFAULT_INSTDIR "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
!endif
InstallDir "${FOOLSCAP_DEFAULT_INSTDIR}"
ShowInstDetails show
ShowUnInstDetails show

# 注册到资源管理器“打开方式”候选列表，不修改用户的默认程序关联
!define FOOLSCAP_APP_KEY "Software\Classes\Applications\${PRODUCT_EXECUTABLE}"

!macro FOOLSCAP_REGISTER_OPENWITH EXT
    WriteRegStr SHELL_CONTEXT "${FOOLSCAP_APP_KEY}\SupportedTypes" "${EXT}" ""
    WriteRegStr SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithList\${PRODUCT_EXECUTABLE}" "" ""
!macroend

!macro FOOLSCAP_UNREGISTER_OPENWITH EXT
    DeleteRegKey SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithList\${PRODUCT_EXECUTABLE}"
!macroend

!macro FOOLSCAP_INSTALL_OPENWITH
    WriteRegStr SHELL_CONTEXT "${FOOLSCAP_APP_KEY}" "FriendlyAppName" "${INFO_PRODUCTNAME}"
    WriteRegStr SHELL_CONTEXT "${FOOLSCAP_APP_KEY}\DefaultIcon" "" "$INSTDIR\${PRODUCT_EXECUTABLE},0"
    WriteRegStr SHELL_CONTEXT "${FOOLSCAP_APP_KEY}\shell\open\command" "" "$\"$INSTDIR\${PRODUCT_EXECUTABLE}$\" $\"%1$\""

    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".txt"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".md"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".markdown"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".json"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".yaml"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".yml"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".toml"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".ini"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".cfg"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".conf"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".log"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".csv"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".xml"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".html"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".css"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".js"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".mjs"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".ts"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".tsx"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".jsx"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".py"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".go"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".rs"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".c"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".h"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".cpp"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".java"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".cs"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".sh"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".bat"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".cmd"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".ps1"
    !insertmacro FOOLSCAP_REGISTER_OPENWITH ".sql"

    System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro FOOLSCAP_UNINSTALL_OPENWITH
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".txt"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".md"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".markdown"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".json"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".yaml"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".yml"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".toml"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".ini"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".cfg"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".conf"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".log"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".csv"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".xml"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".html"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".css"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".js"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".mjs"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".ts"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".tsx"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".jsx"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".py"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".go"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".rs"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".c"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".h"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".cpp"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".java"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".cs"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".sh"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".bat"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".cmd"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".ps1"
    !insertmacro FOOLSCAP_UNREGISTER_OPENWITH ".sql"

    DeleteRegKey SHELL_CONTEXT "${FOOLSCAP_APP_KEY}"
    System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

# 校验系统架构，并按“命令行 /D= 参数 → 已安装目录 → 首个可用非系统固定磁盘 → 系统盘默认路径”确定初始安装目录
Function .onInit
    !insertmacro wails.checkArchitecture

    ${If} $INSTDIR != "${FOOLSCAP_DEFAULT_INSTDIR}"
        Return
    ${EndIf}

    Push $0
    Push $1
    Push $2
    Push $3
    Push $4

    # NSIS 启动时会将 /D= 从 $CMDLINE 剥离；若用户显式传入 /D=默认路径，读取原始命令行保留其选择
    StrCpy $0 ""
    System::Call 'kernel32::GetCommandLineW() p .r0'
    ${If} $0 P<> 0
        System::Call '*$0(&w${NSIS_MAX_STRLEN} .r0)'
        ClearErrors
        ${GetOptionsS} "$0" "/D=" $1
        ${IfNot} ${Errors}
            StrCpy $2 $1 1 -1
            ${If} $2 == "\"
                StrCpy $1 $1 -1
            ${EndIf}
            ${If} $1 == $INSTDIR
                Goto foolscap_oninit_done
            ${EndIf}
        ${EndIf}
    ${EndIf}

    SetRegView 64
    !ifdef WAILS_INSTALL_SCOPE
      !if "${WAILS_INSTALL_SCOPE}" == "user"
        ReadRegStr $0 HKCU "${UNINST_KEY}" "InstallLocation"
      !else
        ReadRegStr $0 HKLM "${UNINST_KEY}" "InstallLocation"
      !endif
    !else
        ReadRegStr $0 HKLM "${UNINST_KEY}" "InstallLocation"
    !endif
    ${If} $0 != ""
        StrCpy $1 $0 1 -1
        ${If} $1 == "\"
            StrCpy $0 $0 -1
        ${EndIf}
        ${If} $0 != ""
            StrCpy $INSTDIR $0
            Goto foolscap_oninit_done
        ${EndIf}
    ${EndIf}

    StrCpy $0 $WINDIR 3
    ${For} $1 ${FOOLSCAP_DRIVE_LETTER_A} ${FOOLSCAP_DRIVE_LETTER_Z}
        IntFmt $2 "%c:\" $1
        ${If} $2 != $0
            System::Call 'kernel32::GetDriveTypeW(w r2) i .r3'
            ${If} $3 = ${FOOLSCAP_DRIVE_FIXED}
                StrCpy $4 0
                System::Call 'kernel32::GetVolumeInformationW(w r2, p 0, i 0, p 0, p 0, *i .r4, p 0, i 0) i .r3'
                IntOp $4 $4 & ${FOOLSCAP_FILE_READ_ONLY_VOLUME}
                ${If} $3 <> 0
                ${AndIf} $4 = 0
                    StrCpy $4 0
                    System::Call 'kernel32::GetDiskFreeSpaceExW(w r2, *l .r4, *l, *l) i .r3'
                    ${If} $3 <> 0
                    ${AndIf} $4 L>= ${FOOLSCAP_MIN_FREE_BYTES}
                        !ifdef WAILS_INSTALL_SCOPE
                          !if "${WAILS_INSTALL_SCOPE}" == "user"
                            StrCpy $INSTDIR "$2Programs\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
                          !else
                            StrCpy $INSTDIR "$2Program Files\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
                          !endif
                        !else
                          StrCpy $INSTDIR "$2Program Files\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
                        !endif
                        ${ExitFor}
                    ${EndIf}
                ${EndIf}
            ${EndIf}
        ${EndIf}
    ${Next}

    foolscap_oninit_done:
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd

Section
    !insertmacro wails.setShellContext

    !insertmacro wails.webview2runtime

    SetOutPath $INSTDIR

    !insertmacro wails.files

    CreateShortcut "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
    CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"

    !insertmacro wails.associateFiles
    !insertmacro wails.associateCustomProtocols
    !insertmacro FOOLSCAP_INSTALL_OPENWITH

    !insertmacro wails.writeUninstaller
    !insertmacro FOOLSCAP_WRITE_UNINSTALL_METADATA
SectionEnd

Section "uninstall"
    !insertmacro wails.setShellContext

    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"
    Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"

    !insertmacro wails.unassociateFiles
    !insertmacro wails.unassociateCustomProtocols
    !insertmacro FOOLSCAP_UNINSTALL_OPENWITH
    !insertmacro FOOLSCAP_UNINSTALL_USERDATA

    Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
    !insertmacro wails.deleteUninstaller
    RMDir "$INSTDIR"

    Push $0
    Push $1
    ${GetParent} "$INSTDIR" $0
    ${GetFileName} "$0" $1
    ${If} $1 == "${INFO_COMPANYNAME}"
        RMDir "$0"
    ${EndIf}
    Pop $1
    Pop $0
SectionEnd
