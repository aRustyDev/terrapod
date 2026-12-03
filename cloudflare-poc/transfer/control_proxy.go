package main

import (
	"errors"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strings"
)

var errInvalidControlOrigin = errors.New("invalid control origin")

// The upstream is the fixed, validated control origin selected at startup.
// No request input can select the destination. Internal gateway protocols are
// intentionally not reachable through this public compatibility handler.
func newControlProxy(origin string, local bool) (http.Handler, error) {
	if !validOrigin(origin, local) {
		return nil, &url.Error{Op: "parse", URL: "control origin", Err: errInvalidControlOrigin}
	}
	target, err := url.Parse(origin)
	if err != nil {
		return nil, err
	}
	if target.Fragment != "" || target.Opaque != "" {
		return nil, errInvalidControlOrigin
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.Out.Host = target.Host
			r.Out.Header.Del("Forwarded")
			r.Out.Header.Del("X-Forwarded-For")
			r.Out.Header.Del("X-Forwarded-Host")
			r.Out.Header.Del("X-Forwarded-Proto")
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Control unavailable", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cleaned := path.Clean(r.URL.Path)
		if cleaned == "/internal" || strings.HasPrefix(cleaned, "/internal/") {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	}), nil
}

func (g *gateway) forward(w http.ResponseWriter, r *http.Request) {
	if g.proxy == nil {
		http.NotFound(w, r)
		return
	}
	g.proxy.ServeHTTP(w, r)
}
