package tools

import (
	"encoding/binary"
	"testing"
)

func TestChart(t *testing.T) {
	b := make([]byte, 46)
	copy(b, "TRAD")
	b[4] = 2
	copy(b[8:], "{}TRCD")
	b[14] = 2
	b[16] = 6
	b[18] = 1
	b[22] = 32
	binary.LittleEndian.PutUint32(b[42:], 234)
	if _, e := decode(b[:45]); e == nil {
		t.Fatal("truncated")
	}
	a, e := decode(b)
	if e != nil || len(a.Points) != 1 || num(a.Points[0]["watts"]) != 234 {
		t.Fatal(a, e)
	}
}
