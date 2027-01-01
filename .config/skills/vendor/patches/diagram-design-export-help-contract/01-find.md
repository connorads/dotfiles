With webfonts the Google Fonts @import leads the stylesheet (followed by
    any opt-in font-family @import such as Simplified Chinese); without it the
    SVG makes no network request and its font stacks fall through to installed
    faces.
