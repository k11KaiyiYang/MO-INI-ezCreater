// SelfTestEntry.cs —— 自测控制台入口（供 build\selftest.exe）
using System;

namespace IniTools
{
    /// <summary>控制台入口：仅调用 SelfTest.Run() 并返回其退出码。</summary>
    internal static class SelfTestEntry
    {
        private static int Main(string[] args)
        {
            int code;
            try
            {
                code = SelfTest.Run();
            }
            catch (Exception ex)
            {
                Console.WriteLine("自测异常: " + ex.Message);
                Console.WriteLine(ex.StackTrace);
                code = 2;
            }
            Console.WriteLine();
            Console.WriteLine("退出码: " + code);
            return code;
        }
    }
}
