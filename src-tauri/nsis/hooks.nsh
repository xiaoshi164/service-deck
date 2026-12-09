; ServiceDeck NSIS Installer Hooks
; Automatically and silently uninstalls any previous ServiceDeck installation
; when advancing past the Welcome page so users never have to choose
; "Uninstall before installing" or click through the old uninstaller prompt.
!include LogicLib.nsh

!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ServiceDeckAutoUninstallOld

Function ServiceDeckAutoUninstallOld
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ServiceDeck" "UninstallString"
  ${If} $0 != ""
    ; Strip surrounding quotes if present
    StrCpy $1 $0 1
    ${If} $1 == '"'
      StrCpy $0 $0 "" 1
      StrCpy $0 $0 -1
    ${EndIf}

    ${If} ${FileExists} "$0"
      ReadRegStr $2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ServiceDeck" "InstallLocation"
      ${If} $2 != ""
        StrCpy $1 $2 1
        ${If} $1 == '"'
          StrCpy $2 $2 "" 1
          StrCpy $2 $2 -1
        ${EndIf}
      ${Else}
        StrCpy $2 "$INSTDIR"
      ${EndIf}

      ${If} $2 != ""
        ; Preserve the previous install directory for the new version
        StrCpy $INSTDIR "$2"
        ; Silently uninstall old version in /UPDATE mode (preserves user config, secrets & shortcuts)
        ExecWait '"$0" /S /UPDATE _?=$2' $3
        ; Clean up the in-place uninstaller binary after silent uninstall completes
        Delete "$0"
      ${EndIf}
    ${Else}
      ; Remove stale uninstall registry key if uninstall.exe is missing
      DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ServiceDeck"
    ${EndIf}
  ${EndIf}
FunctionEnd
