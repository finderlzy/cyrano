# Cyrano

English | [简体中文](guides/zh/README.md)

A video dubbing tool built on speech synthesis and voice conversion, so your favorite anime characters can voice your videos.

> [!WARNING]
> This project is still in development. Features and usage may change.

## What it does

- **Subtitle dubbing**: your video has no voice track. Import subtitles and synthesize each line in the character's voice
- **Voice dubbing**: your video has your own voice. Convert it into the character's voice; subtitles are recognized automatically
- **Train a character's voice**: upload the character's audio, clean and proofread it, then train a model; or import an existing model
- **Export**: the finished video, the dubbed audio track and the subtitle file

Besides videos, you can also give it just an audio clip of yourself reading (handled as voice dubbing), or a script (handled as subtitle dubbing). These have no picture, so only the dubbed audio track and subtitles are exported.

## Terms of use

Obtain the rights to your datasets yourself; do not train on unauthorized datasets! Only train and dub with voices you have the right to use. Get the person's consent before using someone else's voice, and do not use generated content to impersonate or mislead others. You bear full responsibility and all consequences of using this project, including any problems caused by training on unauthorized datasets. The repository and its maintainers are not responsible.

## Deployment

Cyrano has two parts: the **server container** holds the web pages and your data and runs on your own computer, or on a cloud server; the **compute side** uses a GPU for cleaning, training and synthesis. Pick where the compute side runs:

| | [Use Kaggle's GPU](guides/en/kaggle-gpu.md) | [Use your own GPU](guides/en/local-gpu.md) |
|---|---|---|
| Good for | No NVIDIA GPU, or a weak one | An NVIDIA GPU with driver 570 or later |
| Cost | Free, about 30 GPU hours per week | Free |
| Each use | Start the compute side on Kaggle and paste its address into the settings page; stop it when done | Always available once started |

## Guides

- [Deploy with Kaggle's GPU](guides/en/kaggle-gpu.md): server container on your computer, compute side on Kaggle's free GPU
- [Deploy with your own GPU](guides/en/local-gpu.md): both containers on one computer with an NVIDIA GPU
- [Build the images yourself](guides/en/build.md): build both images from source
- [Development](guides/en/development.md): run from source and run the tests

## Acknowledgements

- [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS): speech synthesis, plus the vocal separation, dereverberation and recognition tools used for cleaning
- [Retrieval-based-Voice-Conversion-WebUI](https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI): voice conversion
- [FFmpeg](https://ffmpeg.org/): audio and video conversion and mixing
- [Cordis](https://github.com/cordiverse/cordis): plugin framework

## License

[MIT](LICENSE). Third-party projects used here each have their own licenses; see their repositories.
