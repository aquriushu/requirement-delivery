Set shell = CreateObject("Wscript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
script = root & "\scripts\service.ps1"
choice = MsgBox("启动并打开网页请选「是」。停止请选「否」。", vbYesNoCancel, "需求交付")
If choice = vbYes Then
    shell.Run "powershell -NoProfile -ExecutionPolicy Bypass -File """ & script & """ start", 0, True
ElseIf choice = vbNo Then
    shell.Run "powershell -NoProfile -ExecutionPolicy Bypass -File """ & script & """ stop", 0, True
End If
