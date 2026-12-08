package transcribe_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"wa-gateway/internal/adapters/transcribe"
)

func TestParseFluidAudioJSON(t *testing.T) {
	cases := []struct {
		name    string
		raw     string
		want    string
		wantErr bool
	}{
		{"text field", `{"text":"  hello world  "}`, "hello world", false},
		{"transcript field", `{"transcript":"check invoice"}`, "check invoice", false},
		{"segments field", `{"segments":[{"text":"part one"},{"text":"part two"}]}`, "part one part two", false},
		{"missing fields", `{"duration":1.2}`, "", true},
		{"invalid json", `{not-json`, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := transcribe.ParseFluidAudioJSON([]byte(tc.raw))
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr = %v", err, tc.wantErr)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFluidAudioTranscriber_CachesBySHA256(t *testing.T) {
	dir := t.TempDir()
	audioFile := filepath.Join(dir, "voice.opus")
	if err := os.WriteFile(audioFile, []byte("synthetic-audio-content"), 0o600); err != nil {
		t.Fatal(err)
	}
	countFile := filepath.Join(dir, "calls.txt")

	fakeFFmpeg := filepath.Join(dir, "fake-ffmpeg.sh")
	if err := os.WriteFile(fakeFFmpeg, []byte(`#!/bin/sh
# Last argument is output wav path
eval out=\${$#}
printf 'RIFF-fake-wav' > "$out"
`), 0o700); err != nil {
		t.Fatal(err)
	}

	fakeFluid := filepath.Join(dir, "fake-fluid.sh")
	if err := os.WriteFile(fakeFluid, []byte(`#!/bin/sh
printf '1\n' >> "`+countFile+`"
# Expect: transcribe <wav> --output-json <json>
printf '{"text":"Quarterly invoice ready"}' > "$4"
`), 0o700); err != nil {
		t.Fatal(err)
	}

	tr := transcribe.NewFluidAudio(fakeFFmpeg, fakeFluid)
	first, err := tr.Transcribe(context.Background(), audioFile)
	if err != nil {
		t.Fatalf("first Transcribe: %v", err)
	}
	if first.Text != "Quarterly invoice ready" || first.Engine != "fluidaudiocli" || first.Cached {
		t.Fatalf("unexpected first transcript: %+v", first)
	}

	second, err := tr.Transcribe(context.Background(), audioFile)
	if err != nil {
		t.Fatalf("second Transcribe: %v", err)
	}
	if second.Text != first.Text || !second.Cached {
		t.Fatalf("expected cached second transcript, got %+v", second)
	}

	rawCount, err := os.ReadFile(countFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawCount) != "1\n" {
		t.Fatalf("expected fluidaudiocli invoked once, log=%q", string(rawCount))
	}
}
