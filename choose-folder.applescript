on run argv
    set initialFolder to (POSIX file (item 1 of argv)) as alias
    activate
    try
        set destination to choose folder with prompt "选择 MP4 保存位置" default location initialFolder
        return POSIX path of destination
    on error number -128
        return ""
    end try
end run
