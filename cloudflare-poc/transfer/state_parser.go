package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"strconv"
)

// stateParser validates JSON incrementally. Captures are limited to short root
// keys and lineage; arbitrarily large other strings are never materialized.
type stateParser struct {
	r          *bufio.Reader
	offset     int64
	serial     int64
	lineage    string
	start, end int64
}

func parseState(src io.Reader) (*stateParser, error) {
	p := &stateParser{r: bufio.NewReaderSize(src, 64*1024), serial: -1}
	if err := p.ws(); err != nil {
		return nil, err
	}
	if err := p.object(0, true); err != nil {
		return nil, err
	}
	if err := p.ws(); err != nil {
		return nil, err
	}
	if _, err := p.r.Peek(1); err != io.EOF || p.serial < 0 || p.lineage == "" {
		return nil, errors.New("invalid state document")
	}
	return p, nil
}
func (p *stateParser) take() (byte, error) {
	b, e := p.r.ReadByte()
	if e == nil {
		p.offset++
	}
	return b, e
}
func (p *stateParser) peek() (byte, error) {
	b, e := p.r.Peek(1)
	if e != nil {
		return 0, e
	}
	return b[0], nil
}
func (p *stateParser) ws() error {
	for {
		b, e := p.peek()
		if e == io.EOF {
			return nil
		}
		if e != nil {
			return e
		}
		if b != ' ' && b != '\n' && b != '\r' && b != '\t' {
			return nil
		}
		_, _ = p.take()
	}
}
func (p *stateParser) expect(c byte) error {
	b, e := p.take()
	if e != nil || b != c {
		return errors.New("invalid JSON syntax")
	}
	return nil
}

// Capture has a strict ceiling independent of input size. Long keys are
// validated and skipped, and can never equal a short reserved root key.
func (p *stateParser) str(capture bool) (string, error) {
	if err := p.expect('"'); err != nil {
		return "", err
	}
	var raw []byte
	if capture {
		raw = append(raw, '"')
	}
	add := func(b byte) {
		if capture && len(raw) <= 1024 {
			raw = append(raw, b)
		}
	}
	for {
		b, e := p.take()
		if e != nil {
			return "", errors.New("unterminated JSON string")
		}
		add(b)
		if b == '"' {
			break
		}
		if b < 0x20 {
			return "", errors.New("invalid JSON string")
		}
		if b != '\\' {
			continue
		}
		b, e = p.take()
		if e != nil {
			return "", errors.New("invalid JSON escape")
		}
		add(b)
		if b == 'u' {
			for i := 0; i < 4; i++ {
				h, e := p.take()
				if e != nil || !((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F')) {
					return "", errors.New("invalid Unicode escape")
				}
				add(h)
			}
			continue
		}
		if b != '"' && b != '\\' && b != '/' && b != 'b' && b != 'f' && b != 'n' && b != 'r' && b != 't' {
			return "", errors.New("invalid JSON escape")
		}
	}
	if !capture || len(raw) > 1024 {
		return "", nil
	}
	var result string
	if json.Unmarshal(raw, &result) != nil {
		return "", errors.New("invalid JSON string")
	}
	return result, nil
}
func digit(b byte) bool { return b >= '0' && b <= '9' }
func (p *stateParser) number(capture bool) (string, error) {
	var v []byte
	take := func() byte {
		b, _ := p.take()
		if capture && len(v) < 128 {
			v = append(v, b)
		}
		return b
	}
	b, e := p.peek()
	if e != nil {
		return "", e
	}
	if b == '-' {
		take()
		b, e = p.peek()
		if e != nil {
			return "", e
		}
	}
	if b == '0' {
		take()
		if b, e = p.peek(); e == nil && digit(b) {
			return "", errors.New("invalid number")
		}
	} else if b >= '1' && b <= '9' {
		for {
			b, e = p.peek()
			if e != nil || !digit(b) {
				break
			}
			take()
		}
	} else {
		return "", errors.New("invalid number")
	}
	if b, e = p.peek(); e == nil && b == '.' {
		take()
		b, e = p.peek()
		if e != nil || !digit(b) {
			return "", errors.New("invalid number")
		}
		for {
			b, e = p.peek()
			if e != nil || !digit(b) {
				break
			}
			take()
		}
	}
	if b, e = p.peek(); e == nil && (b == 'e' || b == 'E') {
		take()
		b, e = p.peek()
		if e == nil && (b == '+' || b == '-') {
			take()
		}
		b, e = p.peek()
		if e != nil || !digit(b) {
			return "", errors.New("invalid number")
		}
		for {
			b, e = p.peek()
			if e != nil || !digit(b) {
				break
			}
			take()
		}
	}
	return string(v), nil
}
func (p *stateParser) value(depth int) error {
	if depth > 512 {
		return errors.New("state nesting exceeds the limit")
	}
	if err := p.ws(); err != nil {
		return err
	}
	b, e := p.peek()
	if e != nil {
		return e
	}
	switch b {
	case '{':
		return p.object(depth+1, false)
	case '[':
		_, _ = p.take()
		if err := p.ws(); err != nil {
			return err
		}
		if b, _ = p.peek(); b == ']' {
			_, _ = p.take()
			return nil
		}
		for {
			if err := p.value(depth + 1); err != nil {
				return err
			}
			if err := p.ws(); err != nil {
				return err
			}
			b, e = p.take()
			if e != nil {
				return e
			}
			if b == ']' {
				return nil
			}
			if b != ',' {
				return errors.New("invalid array")
			}
		}
	case '"':
		_, e := p.str(false)
		return e
	case 't', 'f', 'n':
		literal := map[byte]string{'t': "true", 'f': "false", 'n': "null"}[b]
		for i := 0; i < len(literal); i++ {
			if e := p.expect(literal[i]); e != nil {
				return e
			}
		}
		return nil
	default:
		_, e := p.number(false)
		return e
	}
}
func (p *stateParser) object(depth int, root bool) error {
	if depth > 512 {
		return errors.New("state nesting exceeds the limit")
	}
	if err := p.expect('{'); err != nil {
		return err
	}
	if err := p.ws(); err != nil {
		return err
	}
	if b, _ := p.peek(); b == '}' {
		_, _ = p.take()
		return nil
	}
	for {
		if err := p.ws(); err != nil {
			return err
		}
		key, e := p.str(root)
		if e != nil {
			return e
		}
		if err := p.ws(); err != nil {
			return err
		}
		if err := p.expect(':'); err != nil {
			return err
		}
		if err := p.ws(); err != nil {
			return err
		}
		switch key {
		case "serial":
			if p.serial >= 0 {
				return errors.New("duplicate state serial")
			}
			p.start = p.offset
			n, e := p.number(true)
			if e != nil {
				return e
			}
			p.end = p.offset
			p.serial, e = strconv.ParseInt(n, 10, 64)
			if e != nil || p.serial < 0 {
				return errors.New("invalid state serial")
			}
		case "lineage":
			if p.lineage != "" {
				return errors.New("duplicate state lineage")
			}
			p.lineage, e = p.str(true)
			if e != nil || p.lineage == "" {
				return errors.New("invalid state lineage")
			}
		default:
			if e := p.value(depth + 1); e != nil {
				return e
			}
		}
		if err := p.ws(); err != nil {
			return err
		}
		b, e := p.take()
		if e != nil {
			return e
		}
		if b == '}' {
			return nil
		}
		if b != ',' {
			return errors.New("invalid object")
		}
	}
}
