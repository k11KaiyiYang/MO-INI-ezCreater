using System;
using System.Drawing;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>
    /// 窗口位置/大小记忆（v1.07，SPEC_V8 §2）。
    /// 数据存于 UiStateStore：key+".Bounds"（x,y,w,h）、key+".Maximized"（0/1）。
    /// 用法：构造末尾 ApplyBounds(this, "XxxForm")；FormClosing 时 SaveBounds(this, "XxxForm")（调用方 try/catch）。
    /// 依赖：调用方（主窗口/启动流程）已执行 UiStateStore.Load()。
    /// </summary>
    public static class FormStateHelper
    {
        /// <summary>读取并应用窗口位置/大小；数据无效（越界/小于 MinimumSize）时忽略，保持默认居中。</summary>
        public static void ApplyBounds(Form form, string key)
        {
            if (form == null || string.IsNullOrEmpty(key))
            {
                return;
            }
            try
            {
                string saved = UiStateStore.Get(key + ".Bounds", "");
                int maximized = UiStateStore.GetInt(key + ".Maximized", 0);
                Rectangle rect;
                if (TryParseBounds(saved, out rect) && IsAcceptable(form, rect))
                {
                    form.StartPosition = FormStartPosition.Manual;
                    form.Bounds = rect;
                }
                if (maximized != 0)
                {
                    form.WindowState = FormWindowState.Maximized;
                }
            }
            catch (Exception)
            {
            }
        }

        /// <summary>保存窗口位置/大小：普通状态存 Bounds；最大化时存 RestoreBounds 并标记 Maximized=1。</summary>
        public static void SaveBounds(Form form, string key)
        {
            if (form == null || string.IsNullOrEmpty(key))
            {
                return;
            }
            try
            {
                Rectangle rect = form.WindowState == FormWindowState.Normal ? form.Bounds : form.RestoreBounds;
                if (rect.Width <= 0 || rect.Height <= 0)
                {
                    return;
                }
                UiStateStore.Set(key + ".Bounds", FormatBounds(rect));
                UiStateStore.Set(key + ".Maximized", form.WindowState == FormWindowState.Maximized ? "1" : "0");
                UiStateStore.Save();
            }
            catch (Exception)
            {
            }
        }

        /// <summary>矩形 → "x,y,w,h"。</summary>
        public static string FormatBounds(Rectangle rect)
        {
            return string.Format("{0},{1},{2},{3}", rect.X, rect.Y, rect.Width, rect.Height);
        }

        /// <summary>解析 "x,y,w,h"；格式不符返回 false。</summary>
        public static bool TryParseBounds(string text, out Rectangle rect)
        {
            rect = Rectangle.Empty;
            if (string.IsNullOrEmpty(text))
            {
                return false;
            }
            string[] parts = text.Split(',');
            if (parts.Length != 4)
            {
                return false;
            }
            int x;
            int y;
            int w;
            int h;
            if (!int.TryParse(parts[0].Trim(), out x))
            {
                return false;
            }
            if (!int.TryParse(parts[1].Trim(), out y))
            {
                return false;
            }
            if (!int.TryParse(parts[2].Trim(), out w))
            {
                return false;
            }
            if (!int.TryParse(parts[3].Trim(), out h))
            {
                return false;
            }
            if (w <= 0 || h <= 0)
            {
                return false;
            }
            rect = new Rectangle(x, y, w, h);
            return true;
        }

        /// <summary>有效位置：不小于窗口 MinimumSize、尺寸合理、且与任一屏幕工作区相交。</summary>
        private static bool IsAcceptable(Form form, Rectangle rect)
        {
            if (rect.Width < 100 || rect.Height < 100)
            {
                return false;
            }
            if (rect.Width > 20000 || rect.Height > 20000)
            {
                return false;
            }
            Size min = form.MinimumSize;
            if (min.Width > 0 && rect.Width < min.Width)
            {
                return false;
            }
            if (min.Height > 0 && rect.Height < min.Height)
            {
                return false;
            }
            Screen[] screens = Screen.AllScreens;
            for (int i = 0; i < screens.Length; i++)
            {
                if (screens[i].WorkingArea.IntersectsWith(rect))
                {
                    return true;
                }
            }
            return false;
        }
    }
}
