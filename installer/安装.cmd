@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

rem ============================================================
rem  dsh-brain-memory 一键安装
rem  双击运行即可。会自动找到 DSH 的安装目录和当前 profile。
rem ============================================================

set "SCRIPT=%~dp0install.mjs"
if not exist "%SCRIPT%" (
    echo [install] install.mjs not found next to this file
    echo.
    pause
    exit /b 1
)

set "NODE_CMD="
set "USE_ELECTRON="

rem 1) Explicit override
if defined DSH_PLUGIN_NODE if exist "%DSH_PLUGIN_NODE%" (
    set "NODE_CMD=%DSH_PLUGIN_NODE%"
    goto :run
)

rem 2) DSH executable from registry (most reliable, no path guessing)
for %%R in (
  "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
  "HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
  "HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
) do (
  for /f "delims=" %%L in ('reg query "%%~R" /v DisplayIcon /s 2^>nul ^| findstr /i "REG_SZ"') do (
    set "LINE=%%L"
    echo !LINE! | findstr /i "DSH Desktop Harness DeepSeek" >nul
    if not errorlevel 1 if not defined NODE_CMD (
      set "V=!LINE:*REG_SZ    =!"
      for /f "delims=," %%C in ("!V!") do (
        if exist "%%~C" (
          set "NODE_CMD=%%~C"
          set "USE_ELECTRON=1"
        )
      )
    )
  )
)
if defined NODE_CMD goto :run

rem 3) DSH_HOME / DSH_PROFILE_DIR bundled node.cmd
if defined DSH_HOME (
    if exist "%DSH_HOME%\.desktop-bin\node.cmd" (
        set "NODE_CMD=%DSH_HOME%\.desktop-bin\node.cmd"
        goto :run
    )
)
if defined DSH_PROFILE_DIR (
    for %%i in ("%DSH_PROFILE_DIR%\..\..") do (
        if exist "%%~fi\.desktop-bin\node.cmd" (
            set "NODE_CMD=%%~fi\.desktop-bin\node.cmd"
            goto :run
        )
    )
)

rem 4) Standard DSH_HOME locations
if exist "%USERPROFILE%\.dsh\.desktop-bin\node.cmd" (
    set "NODE_CMD=%USERPROFILE%\.dsh\.desktop-bin\node.cmd"
    goto :run
)
if exist "%APPDATA%\dsh-desktop\harness\.desktop-bin\node.cmd" (
    set "NODE_CMD=%APPDATA%\dsh-desktop\harness\.desktop-bin\node.cmd"
    goto :run
)

rem 5) node on PATH
where node >nul 2>&1
if not errorlevel 1 (
    set "NODE_CMD=node"
    goto :run
)

rem 6) Common Node install paths
if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE_CMD=%ProgramFiles%\nodejs\node.exe"
    goto :run
)
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (
    set "NODE_CMD=%LOCALAPPDATA%\Programs\nodejs\node.exe"
    goto :run
)

echo [install] No Node runtime found.
echo.
echo This installer needs Node.js 18+ or an installed DSH Desktop.
echo Options:
echo   A. Open DSH Desktop once, then double-click this file again
echo   B. Set DSH_HOME to your DSH data dir: set DSH_HOME=C:\Users\you\.dsh
echo   C. Point to a Node executable: set DSH_PLUGIN_NODE=D:\Tools\node.exe
echo.
pause
exit /b 1

:run
echo [install] Using Node: %NODE_CMD%
if defined USE_ELECTRON (
    echo [install] Running via DSH with ELECTRON_RUN_AS_NODE=1
    set "ELECTRON_RUN_AS_NODE=1"
)
"%NODE_CMD%" "%SCRIPT%" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXIT_CODE%
