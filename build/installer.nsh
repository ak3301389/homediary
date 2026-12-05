; ---------------------------------------------------------------------------
;  HomeDiary — пользовательский NSIS-скрипт (nsis.include = build/installer.nsh)
;
;  electron-builder подключает этот файл в самом начале генерируемого скрипта,
;  поэтому здесь разрешено объявлять Function и включать стандартные заголовки.
;  Файл компилируется дважды: для установщика и для деинсталлятора
;  (во втором проходе определён BUILD_UNINSTALLER).
;
;  Что делаем:
;    1) пишем таймстамп-лог установки в %TEMP%\homediary-install.log
;       и в %APPDATA%\HomeDiary\install.log;
;    2) переопределяем customCheckAppRunning — строгая проверка ТОЛЬКО процесса
;       HomeDiary.exe через tasklist (никакого поиска по заголовкам окон);
;    3) переопределяем customUnInstallCheck — логируем код возврата
;       деинсталлятора, не показывая модальных окон (иначе тихое обновление
;       "зависает" на невидимом MessageBox).
; ---------------------------------------------------------------------------

!ifndef HOMEDIARY_INSTALLER_NSH
!define HOMEDIARY_INSTALLER_NSH

; FileFunc нужен для ${GetTime}, LogicLib — для ${If}/${Do};
; оба заголовка имеют include-guard, повторное подключение безопасно.
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define HOMEDIARY_EXE "HomeDiary.exe"
!define HOMEDIARY_LOG_NAME "homediary-install.log"
!define HOMEDIARY_APP_DATA_DIR "$APPDATA\HomeDiary"

; ---------------------------------------------------------------------------
;  Тело логгера. Ожидает на стеке строку сообщения.
;  Сохраняет все регистры, поэтому вызывать можно из любого места.
; ---------------------------------------------------------------------------
!macro HOMEDIARY_LOG_BODY
  Exch $R9                      ; $R9 = сообщение
  Push $R8
  Push $R7
  Push $R6
  Push $R5
  Push $R4
  Push $R3
  Push $R2
  Push $R1
  Push $R0

  ; $R1=день, $R2=месяц, $R3=год, $R4=день недели, $R5=часы, $R6=минуты, $R7=секунды
  ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7
  IntFmt $R1 "%02u" $R1
  IntFmt $R2 "%02u" $R2
  IntFmt $R5 "%02u" $R5
  IntFmt $R6 "%02u" $R6
  IntFmt $R7 "%02u" $R7
  StrCpy $R8 "[$R3-$R2-$R1 $R5:$R6:$R7] $R9"

  ; 1) лог в профиле текущего пользователя (%TEMP%)
  FileOpen $R0 "$TEMP\${HOMEDIARY_LOG_NAME}" a
  ${If} $R0 != ""
    FileSeek $R0 0 END
    FileWrite $R0 "$R8$\r$\n"
    FileClose $R0
  ${EndIf}

  ; 2) лог в данных приложения (совпадает с userData Electron)
  CreateDirectory "${HOMEDIARY_APP_DATA_DIR}"
  FileOpen $R0 "${HOMEDIARY_APP_DATA_DIR}\install.log" a
  ${If} $R0 != ""
    FileSeek $R0 0 END
    FileWrite $R0 "$R8$\r$\n"
    FileClose $R0
  ${EndIf}
  ClearErrors

  Pop $R0
  Pop $R1
  Pop $R2
  Pop $R3
  Pop $R4
  Pop $R5
  Pop $R6
  Pop $R7
  Pop $R8
  Pop $R9
!macroend

; Установщик и деинсталлятор — разные процессы, у каждого своя функция.
!ifdef BUILD_UNINSTALLER
  Function un.HomediaryLogLine
    !insertmacro HOMEDIARY_LOG_BODY
  FunctionEnd
!else
  Function HomediaryLogLine
    !insertmacro HOMEDIARY_LOG_BODY
  FunctionEnd
!endif

; Записать строку в оба лога:  !insertmacro HOMEDIARY_LOG "текст"
!macro HOMEDIARY_LOG _message
  Push "${_message}"
  !ifdef BUILD_UNINSTALLER
    Call un.HomediaryLogLine
  !else
    Call HomediaryLogLine
  !endif
!macroend

; Строгая проверка запущенного процесса: только по имени образа HomeDiary.exe.
; Результат (код возврата findstr) кладётся в указанный регистр:
;   0 — процесс найден, иначе — не найден.
!macro HOMEDIARY_IS_RUNNING _result
  nsExec::Exec '"$SYSDIR\cmd.exe" /C tasklist /FI "IMAGENAME eq ${HOMEDIARY_EXE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${HOMEDIARY_EXE}\""'
  Pop ${_result}
!macroend


; ---------------------------------------------------------------------------
;  Установщик/деинсталлятор: проверка запущенного приложения.
;  Переопределяет electron-builder (там процесс ищется через PowerShell по
;  префиксу пути) — нам нужен строго один процесс по имени HomeDiary.exe,
;  без поиска по заголовкам окон.
; ---------------------------------------------------------------------------
!macro customCheckAppRunning
  !ifndef HOMEDIARY_CHECK_APP_RUNNING_EMITTED
    !define HOMEDIARY_CHECK_APP_RUNNING_EMITTED

    !insertmacro HOMEDIARY_LOG "customCheckAppRunning: старт, проверяем ${HOMEDIARY_EXE} через tasklist"

    homediary_check_app_running:
      !insertmacro HOMEDIARY_IS_RUNNING $R0

      ${If} $R0 == 0
        !insertmacro HOMEDIARY_LOG "customCheckAppRunning: ${HOMEDIARY_EXE} запущен (tasklist вернул 0)"

        ${If} ${Silent}
          ; тихий режим (в т.ч. авто-обновление): даём приложению время закрыться
          StrCpy $R1 0
          ${Do}
            Sleep 500
            IntOp $R1 $R1 + 1
            !insertmacro HOMEDIARY_IS_RUNNING $R0
            ${If} $R0 != 0
              ${ExitDo}
            ${EndIf}
          ${LoopUntil} $R1 >= 20

          ${If} $R0 == 0
            !insertmacro HOMEDIARY_LOG "customCheckAppRunning: тихий режим, ${HOMEDIARY_EXE} не закрылся за 10 с — прерываем установку (код 3)"
            SetErrorLevel 3
            Quit
          ${EndIf}
          !insertmacro HOMEDIARY_LOG "customCheckAppRunning: приложение закрылось само, продолжаем"
        ${Else}
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "HomeDiary уже запущен.$\r$\nЗакройте приложение и нажмите «Повтор» для продолжения установки." /SD IDCANCEL IDRETRY homediary_check_app_running
          !insertmacro HOMEDIARY_LOG "customCheckAppRunning: пользователь отменил установку (приложение запущено)"
          SetErrorLevel 3
          Quit
        ${EndIf}
      ${Else}
        !insertmacro HOMEDIARY_LOG "customCheckAppRunning: ${HOMEDIARY_EXE} не запущен, продолжаем установку"
      ${EndIf}
  !endif
!macroend

; ---------------------------------------------------------------------------
;  Установщик: результат работы старого деинсталлятора.
;  $R0 — код возврата; флаг ошибки показывает, что процесс не запустился.
;  Никаких MessageBox: в тихом режиме они вешают авто-обновление.
; ---------------------------------------------------------------------------
!macro customUnInstallCheck
  ${If} ${Errors}
    ClearErrors
    !insertmacro HOMEDIARY_LOG "customUnInstallCheck: деинсталлятор не запустился (ошибка запуска), код возврата: $R0"
  ${Else}
    !insertmacro HOMEDIARY_LOG "customUnInstallCheck: деинсталлятор завершился, код возврата: $R0"
  ${EndIf}

  ${If} $R0 != 0
    !insertmacro HOMEDIARY_LOG "customUnInstallCheck: код возврата $R0 <> 0 — установка продолжается без модальных окон"
  ${EndIf}
!macroend

; Логируем сам факт запуска деинсталлятора (удобно сопоставлять с установкой).
!macro customUnInit
  !insertmacro HOMEDIARY_LOG "customUnInit: запущен деинсталлятор HomeDiary, INSTDIR=$INSTDIR"
!macroend

!endif ; HOMEDIARY_INSTALLER_NSH
