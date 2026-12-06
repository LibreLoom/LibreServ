package feed

import (
	"encoding/json"
	"testing"
)

func TestPQSignVerifyAndTamper(t *testing.T) {
	priv, pub, err := GeneratePQKey()
	if err != nil {
		t.Fatal(err)
	}
	if pub.KeyID == "" || len(pub.KeyID) != 16 {
		t.Fatalf("key id %q", pub.KeyID)
	}
	feed := []byte(`{"format":1,"unit":"luna","channel":"stable","version":"0.0.1"}`)
	env, err := SignPQ(priv, feed)
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyPQ([]PQPublicKey{pub}, feed, env); err != nil {
		t.Fatalf("verify: %v", err)
	}

	// The feed bytes are covered, not just parsed: one changed byte fails.
	bad := append([]byte{}, feed...)
	bad[len(bad)-1] = '2'
	if err := VerifyPQ([]PQPublicKey{pub}, bad, env); err == nil {
		t.Fatal("a tampered feed verified")
	}

	// A different key id must not fall back to any other trusted key.
	otherPriv, otherPub, err := GeneratePQKey()
	if err != nil {
		t.Fatal(err)
	}
	_ = otherPriv
	if err := VerifyPQ([]PQPublicKey{otherPub}, feed, env); err == nil {
		t.Fatal("a feed verified with an unrelated key")
	}

	// Both signatures are required: zeroing either half fails.
	var parsed PQEnvelope
	if err := json.Unmarshal(env, &parsed); err != nil {
		t.Fatal(err)
	}
	parsed.MLDSA = ""
	noML, _ := json.Marshal(parsed)
	if err := VerifyPQ([]PQPublicKey{pub}, feed, noML); err == nil {
		t.Fatal("a missing ML-DSA half verified")
	}
	if err := json.Unmarshal(env, &parsed); err != nil {
		t.Fatal(err)
	}
	parsed.SLHDSA = ""
	noSLH, _ := json.Marshal(parsed)
	if err := VerifyPQ([]PQPublicKey{pub}, feed, noSLH); err == nil {
		t.Fatal("a missing SLH-DSA half verified")
	}
}

func TestPQPublicKeyFileRoundTrip(t *testing.T) {
	_, pub, err := GeneratePQKey()
	if err != nil {
		t.Fatal(err)
	}
	text, err := json.Marshal(PQPublicKeyFile{Version: 1, Keys: []PQPublicKey{pub}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := ParsePQPublicKeyFile(string(text))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].KeyID != pub.KeyID {
		t.Fatalf("round trip: %+v", got)
	}
}
