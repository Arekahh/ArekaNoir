@echo off
set "EXT=%APPDATA%\Adobe\CEP\extensions"
if exist "%EXT%\com.areka.noir" rmdir /S /Q "%EXT%\com.areka.noir"
echo ArekaNoir removed. Python packages and downloaded models were left in place.
pause
