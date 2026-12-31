package companionsync

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/http"
	"strings"
	"testing"
)

func TestFilterCookiesByDomainsAndNormalize(t *testing.T) {
	domains := normalizeCookieDomains("www.doubao.com", nil)
	if len(domains) < 2 {
		t.Fatalf("expected host + parent domain, got %v", domains)
	}
	cookies := []CapturedCookie{
		{Name: "sessionid", Value: "abc", Domain: ".doubao.com"},
		{Name: "ttwid", Value: "xyz", Domain: "www.doubao.com"},
		{Name: "other", Value: "123", Domain: ".google.com"},
	}
	got := filterCookiesByDomains(cookies, []string{"doubao.com"})
	if len(got) != 2 {
		t.Fatalf("expected 2 doubao cookies, got %+v", got)
	}
}

func TestFetchCDPCookiesAgainstMockWebSocketServer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		req, err := http.ReadRequest(bufio.NewReader(conn))
		if err != nil {
			return
		}
		key := req.Header.Get("Sec-WebSocket-Key")
		h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		accept := base64.StdEncoding.EncodeToString(h[:])
		_, _ = conn.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n"))

		// Read client masked frame
		br := bufio.NewReader(conn)
		_, _ = readWSServerTextFrame(br)

		// Write unmasked server text frame
		resp := []byte(`{"id":1,"result":{"cookies":[{"name":"sessionid","value":"ok123","domain":".doubao.com"}]}}`)
		var frame bytes.Buffer
		frame.WriteByte(0x81)
		if len(resp) < 126 {
			frame.WriteByte(byte(len(resp)))
		} else {
			frame.WriteByte(126)
			_ = binary.Write(&frame, binary.BigEndian, uint16(len(resp)))
		}
		frame.Write(resp)
		_, _ = conn.Write(frame.Bytes())
	}()

	wsURL := "ws://" + ln.Addr().String() + "/devtools/browser/test"
	cookies, err := fetchCDPCookies(wsURL, "Storage.getCookies")
	if err != nil {
		t.Fatalf("fetchCDPCookies failed: %v", err)
	}
	if len(cookies) != 1 || cookies[0].Name != "sessionid" || !strings.Contains(cookies[0].Domain, "doubao.com") {
		t.Fatalf("unexpected cookies: %+v", cookies)
	}
}
