# Сторонние компоненты

Краткий указатель лицензий. Полные тексты и copyright notices соответствующих компонентов сохраняются в их исходных дистрибутивах и должны сопровождать бинарную поставку.

| Компонент | Назначение | Лицензия |
|---|---|---|
| Tauri и плагины Tauri | desktop-оболочка | Apache-2.0 / MIT |
| NSIS | пользовательский Windows-установщик | zlib/libpng |
| [EnotDesk 0.6.30](https://github.com/Flint-sega/enotdesk/releases/tag/v0.6.30), © 2026 the EnotDesk authors | самостоятельный переносимый клиент разовой помощи для Windows x64 | AGPL-3.0-or-later, текст в `EnotDesk/LICENSE`, исходники и сценарии сборки в `EnotDesk/SOURCE.tar.gz`, уведомление в `EnotDesk/NOTICE.txt` |
| [MeshCentral Assistant](https://github.com/Ylianst/MeshCentralAssistant) 0.1.0.1, Ylian Saint-Hilaire | видимое приложение для разовой помощи на Windows | Apache-2.0, полный текст в `MeshCentral Assistant/LICENSE` |
| Microsoft Edge WebView2 Fixed Version Runtime | встроенный Windows webview | Microsoft Edge WebView2 Runtime license; разрешено распространение только как части приложения |
| Microsoft Visual C++ Redistributable | app-local библиотеки для LibreOffice на чистой Windows | Microsoft Visual Studio licensing terms; распространяется только как часть приложения |
| React, React DOM, Vite | пользовательский интерфейс | MIT |
| Rust и crates.io зависимости, включая zstd | локальный host, SQLite, архивы, XLSX | лицензии отдельных пакетов; преимущественно Apache-2.0 / MIT / BSD-3-Clause |
| Python | runtime worker | Python Software Foundation License |
| NumPy | обработка изображений | BSD-3-Clause |
| Pillow | обработка изображений | HPND |
| [pi-heif](https://pypi.org/project/pi-heif/1.4.0/) с libheif и libde265 | локальное чтение фото HEIC/HEIF | BSD-3-Clause / LGPL-3.0, полные notices входят в `heif-licenses` |
| pypdf | операции с PDF | BSD-3-Clause |
| pypdfium2 / PDFium | рендеринг PDF | Apache-2.0 / BSD-3-Clause и notices Chromium/PDFium |
| python-docx | чтение DOCX | MIT |
| ReportLab | генерация PDF | BSD-3-Clause |
| Noto Sans | встроенный шрифт кириллицы для PDF-выгрузок | SIL Open Font License 1.1 |
| Tesseract OCR | распознавание текста | Apache-2.0 |
| tessdata / tessdata_fast | языковые модели OCR | Apache-2.0 |
| LibreOffice | локальная конвертация DOCX | MPL-2.0 / LGPL-3.0-or-later |
| SQLite | локальные базы | Public Domain |

Установщик Windows включает неизменённый `MeshCentralAssistant.exe` из [meshcentral@1.3.2](https://www.npmjs.com/package/meshcentral/v/1.3.2). Программа находится в отдельной папке `MeshCentral Assistant` рядом с лицензией. СБК запускает Ассистент только по кнопке пользователя. Установщик не настраивает сервер, постоянный доступ, службу или автозапуск Ассистента.

LibreOffice, Tesseract и WebView2 запускаются как самостоятельные локальные компоненты. Ссылки и контрольные суммы загрузок закреплены в `scripts/stage_libreoffice.py` и release workflow. Библиотеки Microsoft Visual C++ копируются из официальной среды сборки как поддерживаемый app-local runtime. WebView2 и runtime Microsoft не распространяются отдельно от приложения и не используются не по назначению.

## EnotDesk

Основной установщик Windows включает неизменённый переносимый файл `EnotDesk-win-x64.exe` и [соответствующие исходники](https://github.com/Flint-sega/enotdesk/tree/1dca6436de6a4bed32fde3388022850986475edf). СБК открывает его отдельным процессом только по кнопке. Установщик не настраивает с ним сеансы, системную службу или автоматический запуск. Для окна оператора в macOS используется веб-интерфейс сервера. Настольный клиент EnotDesk для macOS не поставляется.
