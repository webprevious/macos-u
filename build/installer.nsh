; Custom NSIS script for 小果Mac启动盘
; Automatically prefers D:, E:, F:, G: fixed local drives (with >= 500 MB free) over C: drive.

!include "FileFunc.nsh"

!macro customInit
  StrCpy $R1 ""

  ; Check D:\ -> E:\ -> F:\ -> G:\ in order
  System::Call 'kernel32::GetDriveTypeW(w "D:\") i .r0'
  ${If} $0 == 3
    ${DriveSpace} "D:\" "/D=F /S=M" $R2
    ${If} $R2 >= 500
      StrCpy $R1 "D:\XiaoGuoMacUSB"
      Goto done_drive_pick
    ${EndIf}
  ${EndIf}

  System::Call 'kernel32::GetDriveTypeW(w "E:\") i .r0'
  ${If} $0 == 3
    ${DriveSpace} "E:\" "/D=F /S=M" $R2
    ${If} $R2 >= 500
      StrCpy $R1 "E:\XiaoGuoMacUSB"
      Goto done_drive_pick
    ${EndIf}
  ${EndIf}

  System::Call 'kernel32::GetDriveTypeW(w "F:\") i .r0'
  ${If} $0 == 3
    ${DriveSpace} "F:\" "/D=F /S=M" $R2
    ${If} $R2 >= 500
      StrCpy $R1 "F:\XiaoGuoMacUSB"
      Goto done_drive_pick
    ${EndIf}
  ${EndIf}

  System::Call 'kernel32::GetDriveTypeW(w "G:\") i .r0'
  ${If} $0 == 3
    ${DriveSpace} "G:\" "/D=F /S=M" $R2
    ${If} $R2 >= 500
      StrCpy $R1 "G:\XiaoGuoMacUSB"
      Goto done_drive_pick
    ${EndIf}
  ${EndIf}

  done_drive_pick:
  ${If} $R1 != ""
    StrCpy $INSTDIR $R1
  ${EndIf}
!macroend
