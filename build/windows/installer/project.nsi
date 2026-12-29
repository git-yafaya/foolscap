Unicode true

!include "wails_tools.nsh"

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

Name "${INFO_PRODUCTNAME}"
OutFile "..\..\bin\${INFO_PROJECTNAME}-${ARCH}-installer.exe"
!ifdef WAILS_INSTALL_SCOPE
  !if "${WAILS_INSTALL_SCOPE}" == "user"
    InstallDir "$LOCALAPPDATA\Programs\${INFO_PRODUCTNAME}"
  !else
    InstallDir "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
  !endif
!else
  InstallDir "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
!endif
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

Function .onInit
    !insertmacro wails.checkArchitecture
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
    ${If} $INSTDIR == "$PROGRAMFILES64\${INFO_COMPANYNAME}\${INFO_PRODUCTNAME}"
        RMDir "$INSTDIR\.."
    ${EndIf}
SectionEnd
