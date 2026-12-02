use framework "Foundation"
use scripting additions

on run
	return
end run

on open location loginURL
	try
		set accountDescription to my invokeHandler("describe", loginURL)
		my confirmLogin(accountDescription)
		my invokeHandler("open", loginURL)
	on error errorText number errorNumber
		if errorNumber is not -128 then display alert "Yumi Meter couldn't start sign-in" message errorText
	end try
end open location

on confirmLogin(accountDescription)
	activate
	display dialog accountDescription with title "Yumi Meter account sign-in" buttons {"Cancel", "Open Terminal"} default button "Cancel" cancel button "Cancel"
end confirmLogin

on invokeHandler(actionName, loginURL)
	set settingsPath to POSIX path of (path to resource "install.json")
	set settingsData to current application's NSData's dataWithContentsOfFile:settingsPath
	set settings to current application's NSJSONSerialization's JSONObjectWithData:settingsData options:0 |error|:(missing value)
	set task to current application's NSTask's new()
	task's setLaunchPath:(settings's objectForKey:"node")
	task's setArguments:{(settings's objectForKey:"handler"), actionName, settingsPath, loginURL}
	set responsePipe to current application's NSPipe's pipe()
	task's setStandardOutput:responsePipe
	task's setStandardError:responsePipe
	task's |launch|()
	set responseData to responsePipe's fileHandleForReading()'s readDataToEndOfFile()
	task's waitUntilExit()
	set responseText to (current application's NSString's alloc()'s initWithData:responseData encoding:(current application's NSUTF8StringEncoding)) as text
	if (task's terminationStatus()) is not 0 then error responseText
	return responseText
end invokeHandler
