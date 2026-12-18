const audioStream = await client.speechToSpeech.convert("selected_voice_id", {
  audio: createReadStream("source.mp3"),
  modelId: "eleven_voice_changer_v2",
  outputFormat: "mp3_44100_128",
