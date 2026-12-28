# Local file delivery

## Upload a file

Measure the file's exact `size_bytes`. Request `tripo_create_image_upload_grant`
with its MIME `content_type` for an image, or `tripo_create_model_upload_grant`
with its `format` for a model. PUT the original bytes to
`upload_grant.upload_url` before `expire_time`, using `required_headers` and
the declared image type or `application/octet-stream` for models. Stop on a
cross-origin redirect. Use the grant's `object_key` only after the PUT succeeds.

## Save the requested file

Use the signed `download_url` from the requested image, motion, clip or model
export. If it expires, refresh the same asset or export. If the export has no
download link, report its ID and the missing link. For local delivery, verify
the saved file and return its path and format to the user.

For a Blender FBX with embedded textures, request `format: fbx`,
`fbx_preset: blender` and `texture_packaging: embedded`.

## Meshopt GLB compatibility in Blender

If a fresh GLB export link returns HTTP 403, try the same signed URL once
with an HTTP/2-capable curl. Set `signed_url` privately, disable shell tracing
and send no MCP credentials to the download host.

```sh
printf 'url = "%s"\n' "$signed_url" | \
  curl --disable --http2 --fail --silent --show-error --output model_meshopt.glb --config -
```

Verify that the download is a complete GLB. If Blender cannot import it,
check `extensionsUsed` and `extensionsRequired` for `EXT_meshopt_compression`.
When Meshopt is unsupported, keep the original and decode a separate file
with the [glTF Transform CLI](https://gltf-transform.dev/cli).

```sh
gltf-transform copy model_meshopt.glb model_decoded.glb
```

If the importer also requires unquantized vertex attributes, use this
alternative on the original file.

```sh
gltf-transform dequantize model_meshopt.glb model_for_blender.glb
```

Recheck the resulting extensions and test the converted file in Blender
when available. Report which checks ran. Dequantization cannot recover
precision lost during quantization.
