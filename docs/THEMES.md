# Color Palettes

The app ships with 10 color palettes. You choose one for regular mode and one for sidequest mode during onboarding. Change them anytime from the course map (press `5`) or from within a lesson (press `p`).

## Available Palettes

| # | Name | Description | Feel |
|---|------|-------------|------|
| 1 | **Scholar** | Warm coral and soft blue | Classic, professional |
| 2 | **Midnight** | Deep purple and electric blue | Night owl, focused |
| 3 | **Ember** | Warm amber and deep red | Fireside, warm |
| 4 | **Forest** | Emerald green and warm earth | Grounded, natural |
| 5 | **Ocean** | Teal and cyan | Deep, calm |
| 6 | **Neon** | Hot pink and electric green | Cyberpunk, energetic |
| 7 | **Sunset** | Peach and warm purple | Golden hour, relaxed |
| 8 | **Arctic** | Ice blue and silver | Clean, sharp |
| 9 | **Sakura** | Soft pink and lavender | Cherry blossom, gentle |
| 10 | **Sidequest** | Golden yellow, crimson, electric blue | Adventure mode |

Each palette applies to: headings, subheadings, progress bars, borders, highlights, checkmarks, and the AI insight label.

## Per-Course Palettes

Palette choices are saved per course. You can use Neon for one course and Sakura for another — each journal stores its own main and sidequest palette.

## Palette in Settings

From the course map, press `5` to enter palette settings:
- Press `1-9` or `0` to select a palette
- Press `t` to toggle between editing your main palette and sidequest palette
- Changes apply immediately — you'll see the colors shift as you browse
- Press `Esc` to go back

## Custom Course Themes

Course authors can set default colors in `course.yaml`:

```yaml
theme:
  primary: [255, 100, 50]     # Accent color (RGB)
  secondary: [80, 140, 220]   # Subheading color (RGB)
  progress: [60, 180, 100]    # Progress bar color (RGB)
```

These serve as the initial palette before the user makes their own choice.
