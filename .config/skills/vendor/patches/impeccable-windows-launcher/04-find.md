:no_checksum
if defined openai_plugin_root call :openai_sandbox_fallback %*
if defined openai_plugin_root if not errorlevel 1 exit /b 0
echo impeccable: no checksum for engine %version% (%asset%) in "%manifest%"; refusing the unverified download 1>&2
exit /b 127

:cache_directory_failed
echo impeccable: engine %version% is not installed; cannot create cache directory: "%IMPECCABLE_HOME%\bin\%version%" 1>&2
goto setup_failed

:staging_write_failed
call :discard_staging

:cache_write_failed
echo impeccable: engine %version% is not installed; cannot write to cache directory: "%IMPECCABLE_HOME%\bin\%version%" 1>&2
goto setup_failed

:curl_missing
echo impeccable: cannot download engine %version%; curl.exe is unavailable. 1>&2
goto setup_failed

:download_failed
call :discard_staging
if not "%http_status:~0,1%"=="5" goto download_generic
if "%http_status:~2,1%"=="" goto download_generic
if /I "%download_host%"=="github.com" goto download_github
if /I "%download_host:~-11%"==".github.com" goto download_github
if /I "%download_host%"=="githubusercontent.com" goto download_github
if /I "%download_host:~-22%"==".githubusercontent.com" goto download_github
echo impeccable: could not download engine %version%: %download_host% is failing right now (HTTP %http_status%), a server error on %download_host%'s side. Try again later. 1>&2
exit /b 127
:download_github
echo impeccable: could not download engine %version%: GitHub's downloads are failing right now (HTTP %http_status% from %download_host%). This is an outage on GitHub's side, not a problem with your setup or the CLI, so updating won't help. Check https://www.githubstatus.com and run the same command again once GitHub has recovered. 1>&2
exit /b 127
:download_generic
rem Delayed expansion keeps cmd metacharacters in curl's message literal.
setlocal EnableDelayedExpansion
if defined curl_error set "curl_error=: !curl_error!"
echo impeccable: could not download engine %version% from !url! (curl exit %fetch_result%!curl_error!); check network access and the release URL. 1>&2
endlocal

:setup_failed
if defined openai_plugin_root call :openai_sandbox_fallback %*
if defined openai_plugin_root if not errorlevel 1 exit /b 0
echo Engine %version% setup needs network access and write permission to "%IMPECCABLE_HOME%\bin\%version%". 1>&2
echo Run this launcher ("%~f0") with engine-probe in a terminal that has those permissions, then retry the original command. 1>&2
echo Alternatively, set IMPECCABLE_HOME to a writable cache location, or IMPECCABLE_BIN to a preinstalled engine binary. 1>&2
exit /b 127

:fail
if defined openai_plugin_root call :openai_sandbox_fallback %*
if defined openai_plugin_root if not errorlevel 1 exit /b 0
echo impeccable: no engine binary found (looked in %bin%, %cached%, PATH). 1>&2
echo Download impeccable-windows-%arch%.exe from https://github.com/pbakaus/impeccable/releases (tag engine-v%version%) and save it as %cached%, or set IMPECCABLE_BIN to a preinstalled engine binary. Docs: https://impeccable.style 1>&2
exit /b 127
