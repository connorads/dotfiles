audio_stream = client.speech_to_speech.convert(
    voice_id="selected_voice_id",
    audio=audio_file,
    model_id="eleven_voice_changer_v2",
    voice_changer_mode="speech",
