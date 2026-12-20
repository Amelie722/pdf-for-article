' 개발 중인 최신 코드로 논문 리더를 켠다 (바탕화면·시작 메뉴 바로 가기용).
' - 검은 명령 창 없이 실행한다.
' - 켤 때마다 빌드(1초 안팎)하므로 항상 최신 코드다. 이미 켜져 있으면 빌드하지 않고 켜진 창을 앞으로 가져온다.
' - npm run start:debug: 켜 둔 앱을 개발자가 들여다볼 수 있는 디버그 포트(이 PC 안에서만, 127.0.0.1:9333)를 연다.
Option Explicit
Dim fso, shell, project
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
project = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = project
shell.Run "cmd /c npm run start:debug", 0, False
