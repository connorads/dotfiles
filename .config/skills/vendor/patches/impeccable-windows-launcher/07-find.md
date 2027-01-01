if exist "%~dp0..\..\..\.codex-plugin\plugin.json" set "openai_plugin_root=%~dp0..\..\.."& set "openai_plugin_manifest=%~dp0..\..\..\.codex-plugin\plugin.json"
if not defined openai_plugin_root if exist "%~dp0..\..\..\plugin.json" set "openai_plugin_root=%~dp0..\..\.."& set "openai_plugin_manifest=%~dp0..\..\..\plugin.json"
